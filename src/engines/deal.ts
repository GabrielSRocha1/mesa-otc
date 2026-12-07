/**
 * Deal Engine — núcleo agnóstico de cadeia. Cria a Deal, orquestra verificações (ativos → preço → liquidez → rota),
 * congela termos e dealHash, coordena funding/assinaturas e delega a liquidação ao Settlement Engine.
 * Toda transição passa por `transition()`: mapa fechado, expiração síncrona, evento encadeado, auditoria, métrica, lock otimista.
 */
import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { computeDealHash, newId, randomHex, sha256Hex, canonicalize, NETWORK_KEY_SCHEME, ROLE_ORDER, SIGNING_ORDER, PRE_SETTLING_EXPIRABLE, TERMINAL_STATES, type Deal, type DealState, type Environment, type Leg, type Participant, type Role, type Terms, type CanonicalAsset, type Network } from '../domain/types.js';

import { SIGN_WINDOW_MS } from '../domain/constants.js';
import { CREATION_WINDOW_SECONDS } from '../onchain/core/constants.js';
import { commissionInSellerAsset } from '../onchain/core/fee.js';
/** Janela rolante por assinante: cada papel tem SIGN_WINDOW_MINUTES QUANDO chega a vez dele. */
const SIGNER_WINDOW_MS = SIGN_WINDOW_MS;
import { DomainError } from '../domain/errors.js';
import { assertTransition, CANCELLABLE_STATES } from '../domain/stateMachine.js';
import { hexToBytes } from '@noble/hashes/utils.js';
/** HTLC: hash SHA-256 dos 32 BYTES da preimage (idêntico a `sha256(abi.encodePacked(bytes32))` no contrato e a OP_SHA256 no script Bitcoin). */
export const htlcHashOf = (preimageHex: string): string => sha256Hex(hexToBytes(preimageHex));
/** Divisão igualitária da comissão em bps; o resíduo de arredondamento vai para o primeiro Pay Master. */
export const splitEqual = (commissionBps: number, n: number): number[] => { if (n <= 0) return []; const base = Math.floor(commissionBps / n); const arr = Array<number>(n).fill(base); arr[0] = (arr[0] ?? 0) + commissionBps - base * n; return arr; };
import type { Store } from '../db/repository.js';
import type { AdapterRegistry, ApprovalSignature, DealCommitment, OnChainDealState, SettlementAdapter } from '../adapters/types.js';
import { evmGasPayer, estimateGasPrepayWei } from './gasPrepay.js';
/** Capacidades de pré-pagamento de gás que o adaptador EVM V2 expõe (duck-typed: sim/não-EVM não têm). */
interface GasPrepayAdapter {
  gasPrepayEnforced(): boolean;
  keeperAddress(): string;
  currentGasPriceWei(): Promise<bigint>;
  verifyGasPrepay(txHash: string, from: string, minWei: bigint): Promise<{ valueWei: bigint }>;
}
import type { AssetRegistry } from './assetRegistry.js';
import type { PriceEngine } from './price.js';
import type { LiquidityEngine } from './liquidity.js';
import { RouterEngine } from './router.js';
import type { SignatureEngine, Envelope } from './signature.js';
import type { RiskEngine } from './risk.js';
import type { AuditLog } from '../audit/audit.js';
import type { DealMutator } from './settlement.js';
import { metrics, logger } from '../monitoring/metrics.js';

export const CreateDealInput = z.object({
  assetIn: z.object({ network: z.enum(['bitcoin', 'ethereum', 'solana', 'zcash', 'tron', 'lightning']), chainId: z.string().min(1), contractOrMint: z.string().nullable() }),
  assetOut: z.object({ network: z.enum(['bitcoin', 'ethereum', 'solana', 'zcash', 'tron', 'lightning']), chainId: z.string().min(1), contractOrMint: z.string().nullable() }),
  amountInBase: z.string().regex(/^[1-9][0-9]*$/, 'inteiro positivo em unidades base'),
  discountBps: z.number().int().min(0).max(2000).default(0),
  commissionBps: z.number().int().min(0).max(5000).default(0),
  commissionSplitBps: z.array(z.number().int().min(0).max(5000)).max(2).default([]),
  maxSlippageBps: z.number().int().min(1).max(1000).default(50),
  maxPriceDriftBps: z.number().int().min(10).max(1000).default(100),
  expiresInSec: z.number().int().min(900).max(10 * 86400).default(3600), // até 10 dias: cobre a assinatura sequencial (Nº participantes × janela de 5 min)
  participants: z.array(z.object({ role: z.enum(['SELLER', 'BUYER', 'PAYMASTER_1', 'PAYMASTER_2']), network: z.enum(['bitcoin', 'ethereum', 'solana', 'zcash', 'tron', 'lightning']), chainId: z.string().min(1), address: z.string().min(20).max(120) })).min(3).max(4),
  // LIGHTNING_SWAP: o hashlock e a invoice vêm do COMPRADOR (a mesa não gera a preimage). payment_hash
  // da invoice == lightningHtlcHash == htlcHash do deal. Só válidos quando a perna é lightning.
  lightningHtlcHash: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  lightningInvoice: z.string().min(10).optional(),
  // Operar Indexado: hash do fixing (preço indexado já congelado em valores fixos antes das assinaturas).
  // Quando presente, entra em terms.pricing.indexedFixingHash → dealHash → assinaturas. Opcional (FIXED não envia).
  indexedFixingHash: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  // Operar Indexado: quoteAmount já fixado (perna do Comprador). Substitui o amountOut do oráculo.
  fixedAmountOutBase: z.string().regex(/^[1-9][0-9]*$/).optional(),
  /** Ambiente de REDE da operação (mesa mainnet). Ausente = testnet (compat total). */
  netEnv: z.enum(['mainnet', 'testnet']).optional()
});
export type CreateDealInputT = z.infer<typeof CreateDealInput>;

export interface DealEngineConfig { env: Environment; platformFeeBps: number; paymasterShareBps: number; treasury: string; networkCostUsd: (n: Network) => Promise<string>; execMarginMs: number; defaultExpiresSec: number; /** Preimage HTLC fixa (hex 32B) — só para o runner de swap RESUMÍVEL em testnet: permite recriar a deal com o MESMO htlcHash de um lock já confirmado. Em produção NUNCA é setada (preimage é aleatória por deal). */ htlcPreimageHex?: string; /** Chamado (best-effort) quando a VEZ de assinar passa para um novo papel (deal.turnRole != null) — usado p/ notificar "é sua vez" (Web Push). Nunca deve lançar. */ onTurnChange?: (deal: Deal) => void }
export interface DealEngineDeps { store: Store; registry: AssetRegistry; adapters: AdapterRegistry; price: PriceEngine; liquidity: LiquidityEngine; router: RouterEngine; signature: SignatureEngine; risk: RiskEngine; audit: AuditLog; config: DealEngineConfig; now?: () => number }

export interface DealEventMsg { type: string; dealId: string; state: DealState; at: number; payload: Record<string, unknown> }

export class DealEngine {
  readonly events = new EventEmitter();
  private readonly now: () => number;
  private locks = new Map<string, Promise<unknown>>();
  constructor(private readonly d: DealEngineDeps) { this.now = d.now ?? (() => Date.now()); }

  /* ---------- infraestrutura de transição ---------- */
  /** Serializa operações por Deal no processo (complemento ao lock otimista do store). */
  async withDeal<T>(dealId: string, fn: (deal: Deal) => Promise<T>): Promise<T> {
    const prev = this.locks.get(dealId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => { const deal = await this.d.store.getDeal(dealId); if (!deal) throw new DomainError('DEAL_NOT_FOUND', `Deal ${dealId} não encontrada`); return fn(deal); });
    this.locks.set(dealId, run); try { return await run; } finally { if (this.locks.get(dealId) === run) this.locks.delete(dealId); }
  }
  /** Persistência com evento encadeado + auditoria + emissão. Exposto ao Settlement Engine via mutator(). */
  async persist(deal: Deal, type: string, actor: string, payload: Record<string, unknown> = {}): Promise<void> {
    const expected = deal.version; deal.updatedAt = this.now();
    const last = await this.d.store.lastDealEvent(deal.id); const seq = (last?.seq ?? 0) + 1; const prevHash = last?.hash ?? '0'.repeat(64);
    const hash = sha256Hex(`${prevHash}|${seq}|${type}|${sha256Hex(canonicalize(payload))}|${deal.updatedAt}`);
    await this.d.store.saveDeal(deal, expected); deal.version = expected + 1;
    await this.d.store.appendDealEvent({ seq, dealId: deal.id, type, at: deal.updatedAt, actor, payload, prevHash, hash });
    await this.d.audit.append({ actorType: actor.startsWith('op:') ? 'operator' : actor === 'system' ? 'system' : 'user', actorId: actor, category: `deal.${type}`, dealId: deal.id, payload: { state: deal.state, revision: deal.revision, ...payload } });
    const msg: DealEventMsg = { type, dealId: deal.id, state: deal.state, at: deal.updatedAt, payload }; this.events.emit('deal', msg);
  }
  async transition(deal: Deal, to: DealState, actor: string, payload: Record<string, unknown> = {}): Promise<void> {
    if (PRE_SETTLING_EXPIRABLE.has(deal.state) && this.now() >= deal.expiresAt && to !== 'EXPIRED' && to !== 'CANCELLED' && to !== 'BLOCKED') { await this.expireNow(deal, 'system'); throw new DomainError('DEAL_EXPIRED', 'Deal expirada'); }
    assertTransition(deal.state, to); const from = deal.state; deal.state = to; metrics.transitions.inc({ from, to });
    await this.persist(deal, 'state', actor, { from, to, ...payload }); logger.info({ dealId: deal.id, from, to }, 'transição');
  }

  /* ---------- ordem sequencial de assinatura + janela rolante por assinante ---------- */
  /** Papéis presentes, na ordem obrigatória (Vendedor → PM1 → PM2 → Comprador). */
  private signingOrder(deal: Deal): Role[] { return SIGNING_ORDER.filter(r => deal.participants.some(p => p.role === r)); }
  private hasSigned(deal: Deal, role: Role): boolean { return deal.signatures.some(s => s.role === role && s.revision === deal.revision && s.status === 'valid'); }
  /** Próximo papel que deve assinar (o primeiro da ordem ainda sem assinatura válida). */
  private nextTurn(deal: Deal): Role | null { return this.signingOrder(deal).find(r => !this.hasSigned(deal, r)) ?? null; }
  /** (Re)inicia a vez: define o papel atual e reinicia a janela de 5 min (limitada pelo teto global). */
  private startTurn(deal: Deal): void {
    const next = this.nextTurn(deal);
    deal.turnRole = next;
    deal.turnExpiresAt = next ? Math.min(this.now() + SIGNER_WINDOW_MS, deal.expiresAt) : null;
    // Notifica "é sua vez" (Web Push) — best-effort, nunca quebra a transição de estado.
    if (next) { try { this.d.config.onTurnChange?.(deal); } catch { /* notificação é opcional */ } }
  }
  /** Vez atual expirou (assinante não assinou dentro dos 5 min dele)? */
  private turnExpired(deal: Deal): boolean {
    if (!(deal.state === 'AWAITING_SIGNATURES' && deal.turnExpiresAt != null && this.now() >= deal.turnExpiresAt)) return false;
    // A janela mede DEMORA DE ASSINATURA, não tempo de blockchain: enquanto o depósito do
    // assinante da vez está pendente (ex.: lock BTC aguardando o bloco da testnet, ~10 min >
    // janela de 5), a vez NÃO expira — o teto global (deal.expiresAt) segue valendo. Quando o
    // depósito confirma (fund→FINAL), a janela REINICIA do zero para a assinatura em si.
    const p = deal.participants.find(x => x.role === deal.turnRole);
    if (p?.fundingRequired && p.funding !== 'FINAL') return false;
    // GÁS idem (incidente mainnet op 3): o pré-pagamento do PAGADOR DA VEZ é espera de blockchain +
    // verificação (carteira, confirmações EVM, retry do registro) — não é demora de assinatura.
    // Enquanto PENDING na vez dele, o turno NÃO expira (o teto global deal.expiresAt segue valendo);
    // quando confirma (FUNDED), recordGasPrepay REINICIA a janela só para assinar.
    if (deal.gasPrepay?.status === 'PENDING' && deal.gasPrepay.payerRole === deal.turnRole) return false;
    return true;
  }

  /* ---------- 1. criação ---------- */
  async create(raw: unknown, actor: string): Promise<Deal> {
    const parsed = CreateDealInput.safeParse(raw); if (!parsed.success) throw new DomainError('INVALID_INPUT', 'Entrada inválida', { issues: parsed.error.issues });
    const input = parsed.data; const roles = input.participants.map(p => p.role);
    if (new Set(roles).size !== roles.length || !roles.includes('SELLER') || !roles.includes('BUYER') || !roles.includes('PAYMASTER_1') || (roles.length === 4 && !roles.includes('PAYMASTER_2'))) throw new DomainError('INVALID_INPUT', 'Composição de participantes inválida (Vendedor, Comprador, 1–2 Pay Masters)');
    const addrs = input.participants.map(p => p.address.toLowerCase()); if (new Set(addrs).size !== addrs.length) throw new DomainError('INVALID_INPUT', 'O mesmo endereço não pode ocupar dois papéis');
    const pmCount = roles.filter(r => r.startsWith('PAYMASTER')).length; const split = input.commissionSplitBps.length ? input.commissionSplitBps : splitEqual(input.commissionBps, pmCount);
    if (split.length !== pmCount) throw new DomainError('INVALID_INPUT', `A distribuição da comissão precisa ter ${pmCount} parcela(s)`);
    if (split.reduce((a, b) => a + b, 0) !== input.commissionBps) throw new DomainError('INVALID_INPUT', 'A distribuição da comissão deve totalizar exatamente a comissão total', { commissionBps: input.commissionBps, split });
    if (input.discountBps + input.commissionBps > 10000) throw new DomainError('INVALID_INPUT', 'Deságio + comissão não podem ultrapassar 100%');
    const assetIn = this.d.registry.resolve(input.assetIn); const assetOut = this.d.registry.resolve(input.assetOut);
    if (assetIn.assetId === assetOut.assetId) throw new DomainError('INVALID_INPUT', 'Ativo de saída deve ser diferente do de entrada');
    const netEnv = input.netEnv ?? 'testnet';
    const participants: Participant[] = input.participants.map(p => { const a = this.d.adapters.get(p.network, netEnv); if (!a) throw new DomainError('ADAPTER_UNAVAILABLE', netEnv === 'mainnet' ? `Rede ${p.network} sem adaptador MAINNET configurado` : `Rede ${p.network} não suportada`); if (a.chain.chainId !== p.chainId) throw new DomainError('WALLET_INVALID', `chainId ${p.chainId} inválido para ${p.network}`); if (!a.validateAddress(p.address)) throw new DomainError('WALLET_INVALID', `Endereço inválido para ${p.network}: ${p.address}`); return { ...p, keyScheme: NETWORK_KEY_SCHEME[p.network] }; }).sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
    const seller = participants.find(p => p.role === 'SELLER') as Participant; const buyer = participants.find(p => p.role === 'BUYER') as Participant;
    // Exceção LIGHTNING: o Vendedor (market-maker) entrega BTC via nó LN e assina/recebe no EVM —
    // a carteira dele NÃO fica na "rede" lightning. A entrega é do nó, não da carteira do papel.
    if (assetIn.network !== 'lightning' && seller.network !== assetIn.network) throw new DomainError('WALLET_INVALID', 'A carteira do Vendedor precisa estar na rede do ativo de entrada');
    if (buyer.network !== assetOut.network) throw new DomainError('WALLET_INVALID', 'A carteira do Comprador precisa estar na rede do ativo de saída');
    const isCreator = participants.some(p => p.address.toLowerCase() === actor.toLowerCase()); if (!isCreator) throw new DomainError('NOT_PARTICIPANT', 'O criador precisa ser um dos participantes');
    const t = this.now(); const id = newId('OTC');
    // A janela global (→ terms.expiresAt, que entra no hash) deve ser criada grande o
    // suficiente p/ cobrir as assinaturas sequenciais (Nº participantes × 5 min). O piso
    // por-turno abaixo se adapta: cada vez recebe min(5 min, tempo global restante).
    // LIGHTNING: a perna BTC (assetIn 'lightning', do VENDEDOR/market-maker) é ENTREGUE no settle —
    // o Vendedor NÃO deposita. fundingRequired do Vendedor = false; só o Comprador (USDT) financia.
    const lnSell = assetIn.network === 'lightning';
    const deal: Deal = { id, version: 1, state: 'DRAFT', revision: 1, terms: null, hash: null, draft: { assetIn, assetOut, amountInBase: input.amountInBase, discountBps: input.discountBps, commissionBps: input.commissionBps, commissionSplitBps: split, maxSlippageBps: input.maxSlippageBps, maxPriceDriftBps: input.maxPriceDriftBps, expiresInSec: input.expiresInSec, participants, ...(input.indexedFixingHash ? { indexedFixingHash: input.indexedFixingHash.toLowerCase() } : {}), ...(input.fixedAmountOutBase ? { fixedAmountOutBase: input.fixedAmountOutBase } : {}), ...(netEnv === 'mainnet' ? { netEnv } : {}) },
      participants: participants.map(p => { const fundReq = (p.role === 'SELLER' && !lnSell) || p.role === 'BUYER'; return { ...p, connected: p.address.toLowerCase() === actor.toLowerCase(), fundingRequired: fundReq, funding: fundReq ? 'PENDING' : 'N/A', riskLevel: 'UNKNOWN' }; }),
      requiredSignatures: participants.length, validSignatures: 0, signatures: [], settlement: null, refunds: [], risk: null, createdBy: actor, createdAt: t, updatedAt: t, expiresAt: t + input.expiresInSec * 1000, turnRole: null, turnExpiresAt: null, shareToken: randomHex(32), onChain: {},
      ...(input.lightningHtlcHash ? { lightningHtlcHash: input.lightningHtlcHash.toLowerCase() } : {}), ...(input.lightningInvoice ? { lightningInvoice: input.lightningInvoice } : {}) } as Deal;
    await this.d.store.insertDeal(deal); await this.d.store.appendDealEvent({ seq: 1, dealId: id, type: 'created', at: t, actor, payload: { requiredSignatures: deal.requiredSignatures }, prevHash: '0'.repeat(64), hash: sha256Hex(`created|${id}|${t}`) });
    await this.d.audit.append({ actorType: 'user', actorId: actor, category: 'deal.created', dealId: id, payload: { requiredSignatures: deal.requiredSignatures } });
    const fresh = await this.d.store.getDeal(id) as Deal; await this.transition(fresh, 'CREATED', actor);
    // risco da carteira criadora já na entrada
    const me = fresh.participants.find(p => p.address.toLowerCase() === actor.toLowerCase()) as Deal['participants'][number];
    const r = await this.d.risk.assessWallet(id, me.network, me.address); me.riskLevel = r.level; if (r.decision === 'BLOCK') { await this.block(id, 'Carteira do criador reprovada no screening', 'RS-051 · wallet-screening', 'system'); }
    else await this.persist(fresh, 'wallet.connected', actor, { role: me.role });
    return (await this.d.store.getDeal(id)) as Deal;
  }

  /* ---------- 2. carteiras ---------- */
  async connectWallet(dealId: string, role: Role, address: string, actor: string): Promise<Deal> {
    return this.withDeal(dealId, async deal => {
      this.assertNotTerminal(deal); const p = deal.participants.find(x => x.role === role); if (!p) throw new DomainError('NOT_PARTICIPANT', 'papel inexistente');
      if (p.address.toLowerCase() !== address.toLowerCase() || actor.toLowerCase() !== address.toLowerCase()) throw new DomainError('WALLET_INVALID', 'A carteira conectada não corresponde ao endereço registrado para o papel');
      const r = await this.d.risk.assessWallet(deal.id, p.network, p.address); p.riskLevel = r.level;
      if (r.decision === 'BLOCK') { deal.participants = deal.participants.map(x => x.role === role ? p : x); await this.persist(deal, 'wallet.rejected', actor, { role }); await this.blockInternal(deal, `Carteira do papel ${role} reprovada no screening`, 'RS-051 · wallet-screening', 'system'); return deal; }
      p.connected = true; await this.persist(deal, 'wallet.connected', actor, { role });
      if (deal.state === 'CREATED' && deal.participants.every(x => x.connected)) { await this.transition(deal, 'WALLETS_CONNECTED', 'system'); await this.verifyInternal(deal, 'system'); }
      return deal;
    });
  }

  /* ---------- 3–6. verificação: ativos → preço → liquidez → rota → termos congelados ---------- */
  async verify(dealId: string, actor = 'system'): Promise<Deal> { return this.withDeal(dealId, deal => this.verifyInternal(deal, actor)); }
  private async verifyInternal(deal: Deal, actor: string): Promise<Deal> {
    const end = metrics.verificationSeconds.startTimer(); const dr = deal.draft;
    if (deal.state !== 'WALLETS_CONNECTED' && deal.state !== 'ASSETS_VERIFIED') throw new DomainError('ILLEGAL_TRANSITION', `Verificação não permitida em ${deal.state}`);
    try {
      // v3 — comissão na perna on-chain: com a perna do COMPRADOR externa (paga BTC nativo em HTLC,
      // ou lock Solana com escrow EVM) e o escrow do Vendedor capaz (termsVersion ≥ 3), a comissão
      // dos PMs migra para assetIn: o Vendedor a deposita junto de principal + fee e a perna do
      // comprador vira o valor CHEIO com deságio. Determinístico pelos ativos (espelha o
      // deriveSettlementPlan); escrow legado/Tron/Solana seguem no modo atual (comissão zerada lá).
      const buyerExternal = (dr.assetOut.network === 'bitcoin' && !dr.assetOut.contractOrMint)
        || (dr.assetIn.network === 'ethereum' && dr.assetOut.network === 'solana');
      // A capability da rede do VENDEDOR decide (EVM/Tron com escrow v3 anunciam; legados não).
      const commissionLeg: 'BUYER' | 'SELLER' = buyerExternal
        && this.d.adapters.get(dr.assetIn.network, this.envOf(deal))?.capabilities().commissionOnSellerLeg ? 'SELLER' : 'BUYER';
      if (deal.state === 'WALLETS_CONNECTED') {
        for (const a of [dr.assetIn, dr.assetOut]) { this.d.registry.resolve(a); await this.d.registry.verifyOnChain(a, this.d.adapters, this.envOf(deal)); }
        const seller = deal.participants.find(p => p.role === 'SELLER') as Participant; const bal = await this.d.adapters.require(dr.assetIn.network, this.envOf(deal)).getBalance(seller.address, dr.assetIn);
        // No modo comissão-no-Vendedor o saldo precisa cobrir principal + fee + comissão (tudo em assetIn).
        const required = commissionLeg === 'SELLER'
          ? BigInt(dr.amountInBase) + BigInt(dr.amountInBase) * BigInt(this.d.config.platformFeeBps) / 10000n + commissionInSellerAsset(BigInt(dr.amountInBase), dr.discountBps, dr.commissionBps ?? 0)
          : BigInt(dr.amountInBase);
        if (bal < required) throw new DomainError('FUNDING_REQUIRED', commissionLeg === 'SELLER' ? 'Saldo do Vendedor insuficiente para quantidade + taxa + comissão dos Pay Masters' : 'Saldo do Vendedor insuficiente para a quantidade', { balance: bal.toString(), required: required.toString() });
        await this.transition(deal, 'ASSETS_VERIFIED', actor);
      }
      const snapshot = await this.d.price.quote([dr.assetIn.assetId, dr.assetOut.assetId]);
      if (snapshot.anomaly) { metrics.priceAnomalies.inc(); await this.d.risk.priceAnomaly(deal.id, snapshot.anomalyReasons); throw new DomainError('PRICE_ANOMALY', 'Anomalia de preço entre fontes', { reasons: snapshot.anomalyReasons }); }
      const econ = this.d.price.computeEconomics({ assetIn: dr.assetIn, assetOut: dr.assetOut, amountInBase: dr.amountInBase, snapshot, discountBps: dr.discountBps, commissionBps: dr.commissionBps ?? 0, commissionSplitBps: dr.commissionSplitBps ?? [], platformFeeBps: this.d.config.platformFeeBps, paymasterShareBps: this.d.config.paymasterShareBps, maxSlippageBps: dr.maxSlippageBps, maxPriceDriftBps: dr.maxPriceDriftBps, networkCostUsd: { in: await this.d.config.networkCostUsd(dr.assetIn.network), out: await this.d.config.networkCostUsd(dr.assetOut.network) }, commissionLeg });
      const riskDecision = await this.d.risk.assessDeal(deal, Number(econ.pricing.usdValueIn)); if (riskDecision === 'BLOCK') { await this.blockInternal(deal, 'Limite de risco excedido', 'RS-050 · limits', 'system'); throw new DomainError('RISK_BLOCKED', 'Operação bloqueada por limites de risco'); }
      const liq = await this.d.liquidity.assess({ assetIn: dr.assetIn, assetOut: dr.assetOut, sizeUsd: Number(econ.pricing.usdValueIn), maxSlippageBps: dr.maxSlippageBps });
      if (!liq.sufficient) { await this.persist(deal, 'liquidity.insufficient', actor, { reasons: liq.reasons }); throw new DomainError('LIQUIDITY_INSUFFICIENT', liq.reasons.join('; '), { assessment: liq }); }
      const routes = await this.d.router.plan({ assetIn: dr.assetIn, assetOut: dr.assetOut, participants: dr.participants, expiresInSec: Math.max(60, Math.floor((deal.expiresAt - this.now()) / 1000)), netEnv: this.envOf(deal) }); const route = this.d.router.select(routes);
      const escrowFor = (n: Network) => route.legs.find(l => l.escrowChain === n) as Terms['route']['legs'][number];
      // Operar Indexado: a perna do Comprador é a quantidade JÁ FIXADA (quoteAmount do fixing), não o
      // amountOut do oráculo. FIXED mantém o amountOut do oráculo (comportamento atual, intacto). O fee de
      // protocolo (líquido do Vendedor) acompanha a perna efetivamente entregue ao Vendedor.
      const amountOutBase = dr.fixedAmountOutBase ?? econ.amountOutBase;
      const feeBase = BigInt(amountOutBase) * BigInt(this.d.config.platformFeeBps) / 10000n;
      const legs: Leg[] = [
        { index: 0, asset: dr.assetIn, amountBase: econ.amountInEffectiveBase, from: 'SELLER', to: 'BUYER', escrowChain: dr.assetIn.network, escrowContract: escrowFor(dr.assetIn.network).escrowContract, mode: escrowFor(dr.assetIn.network).mode },
        { index: 1, asset: dr.assetOut, amountBase: amountOutBase, from: 'BUYER', to: 'SELLER', escrowChain: dr.assetOut.network, escrowContract: escrowFor(dr.assetOut.network).escrowContract, mode: escrowFor(dr.assetOut.network).mode }
      ];
      // HTLC on-chain: a mesa GERA a preimage (exposta só ao Vendedor; override no runner resumível).
      // LIGHTNING_SWAP: o htlcHash vem do COMPRADOR (deal.lightningHtlcHash) — a mesa NÃO conhece a
      // preimage (ela nasce no pagamento da invoice). Sem isso, a mesa poderia liquidar sem pagar.
      const lnHash = (deal as Deal & { lightningHtlcHash?: string }).lightningHtlcHash;
      const htlc = route.kind === 'HTLC' ? { preimage: this.d.config.htlcPreimageHex && /^[0-9a-f]{64}$/i.test(this.d.config.htlcPreimageHex) ? this.d.config.htlcPreimageHex.toLowerCase() : randomHex(32) } : null;
      const htlcHash = route.kind === 'LIGHTNING_SWAP' ? lnHash : (htlc ? htlcHashOf(htlc.preimage) : undefined);
      if (route.kind === 'LIGHTNING_SWAP' && !htlcHash) throw new DomainError('INVALID_INPUT', 'operação Lightning exige lightningHtlcHash (payment_hash da invoice do Comprador)');
      // Operar Indexado: o fixing (preço indexado já congelado) entra no pricing congelado → dealHash →
      // envelope assinado pelos 4. FIXED não tem fixing: campo omitido (canonicalize ignora undefined → hash idêntico).
      const pricing = (dr.indexedFixingHash || dr.fixedAmountOutBase)
        ? { ...econ.pricing, ...(dr.indexedFixingHash ? { indexedFixingHash: dr.indexedFixingHash } : {}), ...(dr.fixedAmountOutBase ? { netAmountSellerBase: (BigInt(amountOutBase) - feeBase).toString() } : {}) }
        : econ.pricing;
      const terms: Terms = { schemaVersion: 1, environment: this.d.config.env, dealId: deal.id, revision: deal.revision, createdAt: deal.createdAt, expiresAt: deal.expiresAt, participants: dr.participants, requiredSignatures: deal.requiredSignatures, legs, pricing, route: { routeId: route.routeId, kind: route.kind, legs: route.legs, ...(htlcHash ? { htlcHash } : {}) }, dealNonce: randomHex(16), ...(this.envOf(deal) === 'mainnet' ? { netEnv: 'mainnet' as const } : {}) };
      deal.terms = terms; deal.hash = computeDealHash(terms); (deal as Deal & { htlcPreimage?: string }).htlcPreimage = htlc?.preimage;
      await this.transition(deal, 'LIQUIDITY_VERIFIED', actor, { dealHash: deal.hash.dealHash, routeId: route.routeId, priceSnapshotId: snapshot.id, liquidity: { depthUsd: liq.depthUsd, slippageBps: liq.slippageBps } });
      // O registro on-chain acontece no OPEN (não aqui): escrow real tem janela FIXA de 40 min a
      // partir do createTrade — registrá-la no congelamento dos termos queimava a janela antes de
      // o fluxo começar (fatal na rota HTLC, em que o lock BTC confirma ANTES da abertura).
      return deal;
    } finally { end(); }
  }
  /** Ambiente de REDE da deal: terms congelados mandam; antes do freeze vale o draft. Ausente = testnet. */
  private envOf(deal: Deal): 'mainnet' | 'testnet' {
    return deal.terms?.netEnv ?? deal.draft?.netEnv ?? 'testnet';
  }
  private commitment(deal: Deal): DealCommitment { const t = deal.terms as Terms; const h = deal.hash as NonNullable<Deal['hash']>; return { dealId: deal.id, revision: deal.revision, dealHash: h.dealHash, expiresAt: t.expiresAt, participants: t.participants, legs: t.legs, pricingHash: h.pricingHash, routeHash: h.routeHash, domainHash: h.domainHash, dealNonce: t.dealNonce, feeBps: t.pricing.platformFeeBps, treasury: this.d.config.treasury, htlcHash: t.route.htlcHash, terms: t }; }
  private async registerChain(deal: Deal, chain: Network): Promise<void> {
    if (deal.onChain[chain]?.registered && deal.onChain[chain]?.revision === deal.revision) return; // retry idempotente
    const c = this.commitment(deal);
    const adapter = this.d.adapters.require(chain, this.envOf(deal));
    // (O pré-pagamento de gás NÃO bloqueia mais o registro: o keeper adianta o gás do registro e o
    //  lado-EVM pré-paga NO TURNO DELE, depois de Vendedor+PM assinarem — ver assertGasPrepaidForSigner.)
    try {
      const tx = await adapter.registerDeal(c);
      deal.onChain[chain] = { registered: true, revision: deal.revision, ...(tx.meta ? { meta: tx.meta } : {}) };
      // Escrow real tem janela fixa on-chain (40 min a partir do createTrade): o teto da Deal
      // é clampado a ela (menos a margem de execução) p/ que turnos + liquidação caibam dentro.
      const onChainExpiresAt = typeof tx.meta?.onChainExpiresAt === 'number' ? tx.meta.onChainExpiresAt : null;
      if (onChainExpiresAt) deal.expiresAt = Math.min(deal.expiresAt, onChainExpiresAt * 1000 - this.d.config.execMarginMs);
      await this.persist(deal, 'chain.registered', 'keeper', { chain, tx: tx.ref, ...(tx.meta ? { meta: tx.meta } : {}) });
    } catch (e) { metrics.adapterErrors.inc({ chain, op: 'register' }); throw e; }
  }
  private async registerOnChain(deal: Deal): Promise<void> {
    for (const chain of new Set((deal.terms as Terms).legs.map(l => l.escrowChain))) await this.registerChain(deal, chain);
  }

  /* ---------- pré-pagamento de gás do keeper (lado-EVM banca registro + settle/refund) ---------- */
  private isGasPrepayAdapter(a: unknown): a is GasPrepayAdapter {
    const o = a as Partial<GasPrepayAdapter> | null;
    return !!o && typeof o.gasPrepayEnforced === 'function' && typeof o.keeperAddress === 'function' && typeof o.currentGasPriceWei === 'function' && typeof o.verifyGasPrepay === 'function';
  }
  /**
   * Bloqueia o registro da perna EVM enquanto o lado-EVM não pré-pagar o gás do keeper. Em deals
   * não-EVM (ou adaptador simulado, sem as capacidades) é no-op — preserva todos os fluxos atuais.
   * Calcula o depósito DINÂMICO (gasPrice atual × ciclo × margem), grava PENDENTE e lança 402.
   */
  /**
   * Gate do pré-pagamento de gás NO TURNO do assinante: só dispara quando é a vez do PAGADOR lado-EVM
   * (comprador em BTC↔ETH / mesma-rede) assinar — ou seja, depois de Vendedor+PM. Antes disso é no-op.
   * Em dev/demo (keyring) ou deals não-EVM também é no-op. Lança GAS_PREPAY_REQUIRED (e grava PENDENTE).
   */
  private async assertGasPrepaidForSigner(deal: Deal, role: Role): Promise<void> {
    if (deal.gasPrepay?.status === 'FUNDED') return;
    const due = await this.ensureGasPrepayFlag(deal, role);
    if (!due) return;
    await this.persist(deal, 'gasPrepay.required', 'system', { payer: deal.gasPrepay!.payerRole, requiredWei: deal.gasPrepay!.requiredWei });
    throw new DomainError('GAS_PREPAY_REQUIRED', `Pré-pagamento de gás pendente: o ${deal.gasPrepay!.payerRole} deve pré-pagar o gás do keeper antes de assinar`, { requiredWei: deal.gasPrepay!.requiredWei, payerRole: deal.gasPrepay!.payerRole });
  }
  /**
   * Gate PÚBLICO para as rotas de passo on-chain (/onchain-tx): o pagador lado-EVM não pode executar
   * o signV2 (que MOVE o pagamento dele para o escrow) antes de pré-pagar o gás — senão ele paga o
   * escrow e só depois esbarra no gate da aprovação, deixando fundos no contrato com gás pendente.
   * No-op para os demais papéis/estados; lança GAS_PREPAY_REQUIRED (e grava PENDENTE) para o pagador.
   */
  async requireGasPrepaid(dealId: string, role: Role): Promise<void> {
    await this.withDeal(dealId, async deal => { await this.assertGasPrepaidForSigner(deal, role); return deal; });
  }
  /**
   * Popula deal.gasPrepay=PENDING quando `role` é o pagador lado-EVM e o gás ainda não foi pré-pago.
   * NÃO persiste nem lança — usado tanto pela VIEW (pop-up proativo quando a vez chega ao pagador)
   * quanto pelo gate assertGasPrepaidForSigner. Retorna true se há pré-pagamento pendente para `role`.
   */
  private async ensureGasPrepayFlag(deal: Deal, role: Role): Promise<boolean> {
    if (deal.gasPrepay?.status === 'FUNDED') return false;
    const t = deal.terms; if (!t || !t.legs.some(l => l.escrowChain === 'ethereum')) return false; // sem perna EVM
    const adapter = this.d.adapters.get('ethereum', this.envOf(deal));
    if (!this.isGasPrepayAdapter(adapter) || !adapter.gasPrepayEnforced()) return false; // dev/demo auto-paga
    const payer = evmGasPayer(this.commitment(deal));
    if (payer.role !== role) return false; // só o PAGADOR (comprador em BTC↔ETH) pré-paga
    if (!deal.gasPrepay) {
      const requiredWei = estimateGasPrepayWei(await adapter.currentGasPriceWei());
      deal.gasPrepay = { payerRole: payer.role, payerAddress: payer.address, keeperAddress: adapter.keeperAddress(), requiredWei: requiredWei.toString(), status: 'PENDING' };
    }
    return true;
  }
  /**
   * Registra o depósito de gás: verifica a tx (do pagador → keeper, valor ≥ exigido) e, confirmado,
   * retoma a abertura (registra on-chain + inicia turnos). Reabre com o CRIADOR como ator.
   */
  async recordGasPrepay(dealId: string, txHash: string): Promise<Deal> {
    await this.withDeal(dealId, async deal => {
      const gp = deal.gasPrepay;
      if (!gp) throw new DomainError('INVALID_INPUT', 'esta mesa não requer pré-pagamento de gás');
      if (gp.status !== 'PENDING') return deal; // idempotente (já FUNDED)
      const adapter = this.d.adapters.require('ethereum', this.envOf(deal));
      if (!this.isGasPrepayAdapter(adapter)) throw new DomainError('SETTLEMENT_NOT_ALLOWED', 'adaptador EVM sem suporte a pré-pagamento');
      const { valueWei } = await adapter.verifyGasPrepay(txHash, gp.payerAddress, BigInt(gp.requiredWei));
      deal.gasPrepay = { ...gp, status: 'FUNDED', txRef: txHash, receivedWei: valueWei.toString() };
      // JANELA JUSTA (incidente mainnet 2026-11-01): pagar o gás consome boa parte dos 5 min da vez
      // (carteira + confirmações EVM + verificação) — a op expirava NA ASSINATURA logo após o pagador
      // ter pago. Pagar o gás é PROGRESSO verificável: reinicia a janela da vez dele para os 5 min
      // cobrirem só o que falta (signV2 + aprovação). Não beneficia terceiros (só na vez do pagador).
      if (deal.state === 'AWAITING_SIGNATURES' && deal.turnRole === gp.payerRole) this.startTurn(deal);
      await this.persist(deal, 'gasPrepay.funded', 'system', { txRef: txHash, receivedWei: valueWei.toString(), turnExpiresAt: deal.turnExpiresAt });
      return deal;
    });
    const deal = await this.get(dealId);
    // Gás FUNDED. O pré-pagamento agora ocorre NO TURNO do pagador (depois de Vendedor+PM assinarem),
    // então a mesa já está AWAITING_SIGNATURES — NÃO reabrir (open() é transição ilegal daqui). O
    // pagador apenas reenvia a assinatura dele, que passa pelo gate assertGasPrepaidForSigner.
    // Só reabrimos no fluxo legado (mesa ainda LIQUIDITY_VERIFIED).
    if (deal.state !== 'LIQUIDITY_VERIFIED') return deal;
    try { return await this.open(dealId, deal.createdBy); }
    catch (e) { logger.warn({ dealId, err: (e as Error).message }, 'open pós-gas-prepay adiado (lock/registro pendente)'); return this.get(dealId); }
  }

  /* ---------- 7. abertura para assinaturas ---------- */
  async open(dealId: string, actor: string): Promise<Deal> { return this.withDeal(dealId, async deal => { this.assertCreator(deal, actor);
    // LOCK ANTES DO OPEN (auditoria 2026-10-19): a janela fixa de 40 min do escrow nasce no
    // createTrade — ela NÃO pode ser gasta esperando bloco Bitcoin. A perna HTLC externa precisa
    // estar FINAL antes de registrar a perna de contrato; aqui ainda tentamos detectar um lock já
    // confirmado no cofre (scripts/retry), e sem ele o open devolve FUNDING_REQUIRED com o cofre.
    const ext = (deal.terms as Terms).legs.find(l => l.mode === 'HTLC');
    const extP = ext ? deal.participants.find(x => x.role === ext.from) : undefined;
    if (ext && extP?.fundingRequired && extP.funding !== 'FINAL') {
      await this.registerChain(deal, ext.escrowChain); // deriva o cofre (sem transação) p/ a detecção
      await this.fundLeg(deal, ext.from, actor);       // detecta lock confirmado; lança FUNDING_REQUIRED c/ endereço do cofre se não houver
      if ((extP.funding as string) !== 'FINAL') throw new DomainError('FUNDING_REQUIRED', 'Lock externo visto mas ainda sem confirmações — aguarde o bloco e abra de novo'); // fundLeg muta extP; TS não vê
    }
    await this.registerOnChain(deal); await this.transition(deal, 'AWAITING_SIGNATURES', actor);
    // GATE DE SEQUÊNCIA (auditoria 2026-10-19): com registro PENDENTE de carteira real
    // (createTradeV2 do PM1 ainda não enviado), os TURNOS NÃO começam — sem isso o Vendedor
    // assinava a mesa antes de o contrato existir e o signV2 on-chain dele ficava órfão
    // (a liquidação morreria na validação). startTurnsIfRegistered retoma quando confirmar.
    if (this.registerPendingChains(deal).length) { await this.persist(deal, 'turn.deferred', 'system', { reason: 'register-pending' }); }
    else { this.startTurn(deal); await this.persist(deal, 'turn.started', 'system', { turnRole: deal.turnRole, turnExpiresAt: deal.turnExpiresAt }); }
    return deal; }); }
  /** Redes cujo registro on-chain ficou pendente para a carteira do criador (meta registerPending). */
  private registerPendingChains(deal: Deal): Network[] {
    return (Object.entries(deal.onChain) as [Network, { meta?: Record<string, unknown> } | undefined][]).filter(([, o]) => !!o?.meta?.registerPending).map(([c]) => c);
  }
  /** Retoma os turnos adiados quando o registro pendente CONFIRMAR on-chain (chamado nos polls, com throttle). */
  async startTurnsIfRegistered(dealId: string): Promise<Deal> {
    return this.withDeal(dealId, async deal => {
      if (deal.state !== 'AWAITING_SIGNATURES' || deal.turnRole !== null || deal.validSignatures >= deal.requiredSignatures) return deal;
      const nowSec = Math.floor(this.now() / 1000);
      for (const chain of this.registerPendingChains(deal)) {
        const st = await this.d.adapters.require(chain, this.envOf(deal)).getDealState(deal.id).catch(() => null);
        if (!st || st.status === 'NONE') {
          // Registro ainda não confirmou — segue adiado. MAS a janela de criação do escrow
          // (CREATION_WINDOW) corre a partir do `createdAt` embutido no registerTx: se o criador
          // (PM1) não minerou o createTradeV2 dentro dela, o contrato passa a REVERTER ("createdAt
          // muito antigo"/TradeExpired) e o retry da UI reenvia o MESMO tx morto para sempre —
          // operação presa em "Registro on-chain pendente: execution reverted". Quando a janela do
          // tx atual já venceu (ele JAMAIS poderá ser criado), reconstruímos o registerTx com um
          // `createdAt` fresco: o tradeId antigo nunca existirá, então trocá-lo não perde nada.
          const meta = deal.onChain[chain]?.meta as Record<string, unknown> | undefined;
          const createdAt = typeof meta?.onChainCreatedAt === 'number' ? meta.onChainCreatedAt : null;
          if (meta?.registerPending && createdAt !== null && nowSec > createdAt + CREATION_WINDOW_SECONDS) {
            await this.refreshPendingRegister(deal, chain);
          }
          return deal;
        }
      }
      this.startTurn(deal);
      await this.persist(deal, 'turn.started', 'system', { turnRole: deal.turnRole, turnExpiresAt: deal.turnExpiresAt, reason: 'register-confirmed' });
      return deal;
    });
  }
  /**
   * Reconstrói o registro on-chain PENDENTE (createTradeV2 da carteira real) quando a janela de
   * criação do tx atual expirou sem ele ser minerado. Só é chamado com o estado on-chain em NONE
   * (trade nunca criada) — re-chamar registerDeal regera `createdAt`/tradeId/atestados com um novo
   * now, e re-clampa o teto da Deal à nova janela de 40 min. Sem off-chain signatures ainda (turnos
   * adiados), então trocar o tradeId é seguro.
   */
  private async refreshPendingRegister(deal: Deal, chain: Network): Promise<void> {
    const c = this.commitment(deal);
    const tx = await this.d.adapters.require(chain, this.envOf(deal)).registerDeal(c); // estado NONE ⇒ reconstrói com createdAt fresco
    deal.onChain[chain] = { registered: true, revision: deal.revision, ...(tx.meta ? { meta: tx.meta } : {}) };
    const onChainExpiresAt = typeof tx.meta?.onChainExpiresAt === 'number' ? tx.meta.onChainExpiresAt : null;
    // Ao RENOVAR a janela, o teto deve ESTENDER (não Math.min com o valor já vencido) — limitado só
    // pelo prazo off-chain original dos termos.
    if (onChainExpiresAt) deal.expiresAt = Math.min((deal.terms as Terms).expiresAt, onChainExpiresAt * 1000 - this.d.config.execMarginMs);
    await this.persist(deal, 'chain.register.refreshed', 'keeper', { chain, tx: tx.ref, reason: 'creation-window-expired' });
  }

  /* ---------- 8. funding (dev: simulador; prod: indexer reporta) ---------- */
  async fund(dealId: string, role: Role, actor: string): Promise<Deal> {
    return this.withDeal(dealId, async deal => {
      const leg0 = (deal.terms as Terms | undefined)?.legs[role === 'SELLER' ? 0 : 1] as Leg | undefined;
      // LOCK ANTES DO OPEN (auditoria 2026-10-19): a perna HTLC EXTERNA pode (e deve) ser financiada
      // ainda em LIQUIDITY_VERIFIED — a janela on-chain de 40 min só nasce no open/createTrade,
      // DEPOIS do lock confirmado. As pernas de contrato continuam exigindo AWAITING_SIGNATURES.
      const preOpen = deal.state === 'LIQUIDITY_VERIFIED' && leg0?.mode === 'HTLC';
      if (deal.state !== 'AWAITING_SIGNATURES' && !preOpen) throw new DomainError('SETTLEMENT_NOT_ALLOWED', `Depósito só em AWAITING_SIGNATURES (atual ${deal.state})`);
      const p = deal.participants.find(x => x.role === role); if (!p || !p.fundingRequired) throw new DomainError('NOT_PARTICIPANT', 'papel não deposita');
      if (p.address.toLowerCase() !== actor.toLowerCase()) throw new DomainError('FORBIDDEN', `só a carteira do papel deposita (${role} espera ${p.address}; autenticado ${actor})`, { role, expected: p.address, actor });
      if (p.funding === 'FINAL') return deal;
      if (preOpen) await this.registerChain(deal, (leg0 as Leg).escrowChain); // deriva o cofre (BTC: sem transação) p/ a detecção do lock
      // Depósitos em QUALQUER ordem dentro da fase (2026-10-18): a segurança do swap não depende da
      // ordem (assinaturas e liquidação seguem exigindo as DUAS pernas financiadas); quem tranca BTC
      // e vê o outro lado sumir aguarda o timelock (CSV) para reembolsar via refund.
      await this.fundLeg(deal, role, actor);
      // Depósito confirmou NA VEZ do próprio papel: reinicia a janela de 5 min — o tempo de
      // confirmação da blockchain não pode consumir o prazo de assinar (par do turnExpired acima).
      if ((p.funding as string) === 'FINAL' && deal.turnRole === role) { this.startTurn(deal); await this.persist(deal, 'turn.restarted', 'system', { turnRole: deal.turnRole, turnExpiresAt: deal.turnExpiresAt, reason: 'funding-final' }); } // fundLeg muta p; TS não vê
      return deal;
    });
  }
  /** Detecção/execução do depósito de UMA perna (usada pelo fund e pelo gate do open). */
  private async fundLeg(deal: Deal, role: Role, actor: string): Promise<void> {
    const p = deal.participants.find(x => x.role === role) as Deal['participants'][number];
    const leg = (deal.terms as Terms).legs[role === 'SELLER' ? 0 : 1] as Leg; const adapter = this.d.adapters.require(leg.escrowChain, this.envOf(deal));
    try { const tx = await adapter.deposit(deal.id, leg.index, p.address); const st = await adapter.waitFinal(tx.ref); p.funding = st.status === 'final' ? 'FINAL' : 'SEEN'; await this.persist(deal, 'funded', actor, { role, legIndex: leg.index, tx: tx.ref, status: st.status }); }
    catch (e) { metrics.adapterErrors.inc({ chain: leg.escrowChain, op: 'deposit' }); throw e; }
  }

  /* ---------- 9. assinaturas ---------- */
  async envelope(dealId: string, role: Role, actor: string): Promise<Envelope> {
    return this.withDeal(dealId, async deal => { if (deal.state !== 'AWAITING_SIGNATURES') throw new DomainError('SETTLEMENT_NOT_ALLOWED', 'Deal não está aguardando assinaturas'); const p = deal.participants.find(x => x.role === role); if (!p || p.address.toLowerCase() !== actor.toLowerCase()) throw new DomainError('FORBIDDEN', 'papel não pertence ao ator'); if (this.now() >= deal.expiresAt) { await this.expireNow(deal, 'system'); throw new DomainError('DEAL_EXPIRED', 'Deal expirada'); } return this.d.signature.envelope(deal, role); });
  }
  async submitSignature(dealId: string, sig: ApprovalSignature, actor: string): Promise<{ deal: Deal; count: number }> {
    return this.withDeal(dealId, async deal => {
      if (sig.signer.toLowerCase() !== actor.toLowerCase()) throw new DomainError('FORBIDDEN', 'assinatura de outra carteira');
      const p = deal.participants.find(x => x.role === sig.role);
      if (!p || p.address.toLowerCase() !== sig.signer.toLowerCase()) { metrics.signaturesRejected.inc({ reason: 'wrong_signer' }); throw new DomainError('SIGNATURE_WRONG_SIGNER', 'carteira não é participante neste papel'); }
      if (p.fundingRequired && p.funding !== 'FINAL') { metrics.signaturesRejected.inc({ reason: 'funding' }); throw new DomainError('FUNDING_REQUIRED', 'Deposite no escrow antes de assinar'); }
      // ORDEM OBRIGATÓRIA: Vendedor → PM1 → PM2 → Comprador. Nenhum papel assina antes dos anteriores.
      const order = this.signingOrder(deal); const idx = order.indexOf(sig.role);
      const pending = order.slice(0, idx).filter(r => !this.hasSigned(deal, r));
      if (pending.length) { metrics.signaturesRejected.inc({ reason: 'out_of_order' }); throw new DomainError('SIGNATURE_OUT_OF_ORDER', `Aguardando assinatura de ${pending[0]} antes de ${sig.role}`); }
      // GÁS: já é a vez deste papel (Vendedor+PM assinaram). Se ELE é o pagador lado-EVM e ainda não
      // pré-pagou o gás do keeper, exige agora — antes de depositar/assinar. No-op p/ não-pagador.
      await this.assertGasPrepaidForSigner(deal, sig.role);
      // JANELA POR ASSINANTE: se os 5 min da vez atual estouraram (antes do teto global), a Deal expira.
      // Quando o teto global já venceu, deixa a validação lançar DEAL_EXPIRED (semântica de deal expirada).
      if (this.now() < deal.expiresAt && this.turnExpired(deal)) { metrics.signaturesRejected.inc({ reason: 'turn_expired' }); await this.expireNow(deal, 'system'); throw new DomainError('SIGNATURE_EXPIRED', 'Prazo de 5 minutos desta assinatura expirou'); }
      let envelope: Envelope; try { envelope = await this.d.signature.validateApproval(deal, sig); } catch (e) { metrics.signaturesRejected.inc({ reason: (e as DomainError).code ?? 'invalid' }); if ((e as DomainError).code === 'DEAL_EXPIRED') await this.expireNow(deal, 'system'); throw e; }
      const consumed = await this.d.store.consumeNonce(sig.nonce, this.now()); if (!consumed) throw new DomainError('NONCE_INVALID', 'nonce já utilizado');
      // Adapters reais submetem o passo on-chain da vez (sellerSign/pmSign/buyerSign) ANTES da
      // assinatura mesa ser registrada: se a chain rejeitar, a assinatura mesa é abortada — mesa
      // e chain nunca divergem. O simulador não implementa recordApproval (no-op).
      for (const chain of new Set((deal.terms as Terms).legs.map(l => l.escrowChain))) {
        const adapter = this.d.adapters.require(chain, this.envOf(deal));
        if (adapter.recordApproval) {
          try { const tx = await adapter.recordApproval(deal.id, sig); if (tx) await this.persist(deal, 'chain.approval', actor, { chain, role: sig.role, tx: tx.ref }); }
          catch (e) { metrics.adapterErrors.inc({ chain, op: 'recordApproval' }); throw e; }
        }
      }
      const existing = deal.signatures.find(s => s.role === sig.role && s.revision === deal.revision && s.status === 'valid');
      if (existing) { await this.d.store.updateSignatureStatus(existing.id, 'replaced'); existing.status = 'replaced'; }
      const rec = { id: newId('SG'), dealId: deal.id, revision: deal.revision, role: sig.role, signer: p.address, scheme: sig.scheme, envelopeHash: sha256Hex(envelope.message), signedHash: envelope.payload.dealHash, signature: sig.signature, nonce: sig.nonce, receivedAt: this.now(), status: 'valid' as const };
      await this.d.store.insertSignature(rec); deal.signatures.push(rec); deal.validSignatures = deal.signatures.filter(s => s.revision === deal.revision && s.status === 'valid').length; metrics.signaturesAccepted.inc();
      this.startTurn(deal); // avança a vez para o próximo papel e reinicia a janela de 5 min (null quando todos assinaram)
      // PROATIVO: se a vez acabou de passar para o pagador lado-EVM, marca o gás como PENDENTE AGORA
      // (sem lançar) — assim a view da mesa dele abre o pop-up de pré-pagamento ANTES de ele tentar
      // assinar. O gate em assertGasPrepaidForSigner segue exigindo de fato quando ele assinar.
      if (deal.turnRole) { try { await this.ensureGasPrepayFlag(deal, deal.turnRole); } catch (e) { logger.warn({ dealId: deal.id, err: (e as Error).message }, 'flag de gás proativa falhou (seguindo)'); } }
      await this.persist(deal, 'signature.accepted', actor, { role: sig.role, count: deal.validSignatures, required: deal.requiredSignatures, turnRole: deal.turnRole, turnExpiresAt: deal.turnExpiresAt });
      if (deal.validSignatures === deal.requiredSignatures && deal.participants.every(x => !x.fundingRequired || x.funding === 'FINAL')) { await this.transition(deal, 'FULLY_SIGNED', 'system'); await this.transition(deal, 'SETTLEMENT_VALIDATION', 'system'); this.events.emit('settle', deal.id); }
      return { deal, count: deal.validSignatures };
    });
  }

  /* ---------- 10. revisão de termos (RF-007) ---------- */
  async amend(dealId: string, patch: { discountBps?: number; commissionBps?: number; commissionSplitBps?: number[]; amountInBase?: string; expiresInSec?: number }, actor: string): Promise<Deal> {
    return this.withDeal(dealId, async deal => {
      this.assertCreator(deal, actor); if (!['LIQUIDITY_VERIFIED', 'AWAITING_SIGNATURES'].includes(deal.state)) throw new DomainError('ILLEGAL_TRANSITION', `Edição não permitida em ${deal.state}`);
      return this.superseded(deal, actor, 'terms.changed', patch);
    });
  }
  /** Nova revisão: assinaturas superseded, depósitos devolvidos, hash recalculado após reverificação. Também usado quando rota/preço mudam. */
  private async superseded(deal: Deal, actor: string, reason: string, patch: { discountBps?: number; commissionBps?: number; commissionSplitBps?: number[]; amountInBase?: string; expiresInSec?: number } = {}): Promise<Deal> {
    for (const s of deal.signatures.filter(x => x.revision === deal.revision && x.status === 'valid')) { await this.d.store.updateSignatureStatus(s.id, 'superseded'); s.status = 'superseded'; }
    for (const chain of Object.keys(deal.onChain) as Network[]) { const a = this.d.adapters.require(chain, this.envOf(deal)); await a.supersede(deal.id, deal.revision); for (const leg of (deal.terms as Terms).legs.filter(l => l.escrowChain === chain)) { const st = await a.getDealState(deal.id); if (st.deposits[leg.index]) { const tx = await a.refund(deal.id, leg.index); const p = deal.participants.find(x => x.role === leg.from) as Deal['participants'][number]; p.funding = 'PENDING'; deal.refunds.push({ role: leg.from, legIndex: leg.index, status: 'REFUNDED', txRef: tx.ref }); } } }
    deal.validSignatures = 0; deal.revision += 1; deal.onChain = {}; deal.terms = null; deal.hash = null; deal.turnRole = null; deal.turnExpiresAt = null;
    if (patch.discountBps !== undefined) deal.draft.discountBps = patch.discountBps;
    if (patch.commissionBps !== undefined) { const pm = deal.draft.participants.filter(p => p.role.startsWith('PAYMASTER')).length; const split = patch.commissionSplitBps ?? splitEqual(patch.commissionBps, pm); if (split.length !== pm || split.reduce((a, b) => a + b, 0) !== patch.commissionBps) throw new DomainError('INVALID_INPUT', 'Distribuição da comissão inválida'); deal.draft.commissionBps = patch.commissionBps; deal.draft.commissionSplitBps = split; }
    if (patch.amountInBase) deal.draft.amountInBase = patch.amountInBase; if (patch.expiresInSec) { deal.draft.expiresInSec = patch.expiresInSec; deal.expiresAt = this.now() + patch.expiresInSec * 1000; }
    await this.transition(deal, 'ASSETS_VERIFIED', actor, { reason, revision: deal.revision });
    await this.verifyInternal(deal, actor); return deal;
  }

  /* ---------- 11. cancelamento, bloqueio, expiração, reembolso ---------- */
  async cancel(dealId: string, actor: string): Promise<Deal> {
    return this.withDeal(dealId, async deal => {
      if (!deal.participants.some(p => p.address.toLowerCase() === actor.toLowerCase())) throw new DomainError('FORBIDDEN', 'só participantes cancelam');
      if (!CANCELLABLE_STATES.has(deal.state)) throw new DomainError('ILLEGAL_TRANSITION', `Cancelamento não permitido em ${deal.state}`);
      const funded = deal.participants.some(p => p.funding === 'FINAL');
      if (funded) { for (const chain of Object.keys(deal.onChain) as Network[]) await this.d.adapters.require(chain, this.envOf(deal)).supersede(deal.id, deal.revision); await this.transition(deal, 'CANCELLED', actor); await this.refundAll(deal, 'keeper', true); }
      else await this.transition(deal, 'CANCELLED', actor);
      return deal;
    });
  }
  async block(dealId: string, reason: string, rule: string, actor: string): Promise<Deal> { return this.withDeal(dealId, deal => this.blockInternal(deal, reason, rule, actor)); }
  /** Versão para uso dentro de um contexto já travado por withDeal (evita deadlock do lock por Deal). */
  private async blockInternal(deal: Deal, reason: string, rule: string, actor: string): Promise<Deal> {
    if (TERMINAL_STATES.has(deal.state) || deal.state === 'BLOCKED') return deal; deal.risk = { reason, rule, at: this.now() }; await this.transition(deal, 'BLOCKED', actor, { reason, rule });
    if (actor !== 'system') await this.d.risk.settlementIncident(deal.id, rule, { reason, actor });
    if (deal.participants.some(p => p.funding === 'FINAL')) { for (const chain of Object.keys(deal.onChain) as Network[]) { try { await this.d.adapters.require(chain, this.envOf(deal)).supersede(deal.id, deal.revision); } catch { /* reembolso fica pendente */ } } await this.refundAll(deal, 'keeper', false); }
    return deal;
  }
  /** Varredura de expiração (scheduler) + expiração síncrona. */
  async expireDue(): Promise<string[]> {
    const due = (await this.d.store.listDeals({ states: [...PRE_SETTLING_EXPIRABLE] })).filter(d => d.expiresAt <= this.now() || this.turnExpired(d)); const ids: string[] = [];
    for (const d of due) { await this.withDeal(d.id, async deal => { if (PRE_SETTLING_EXPIRABLE.has(deal.state) && (deal.expiresAt <= this.now() || this.turnExpired(deal))) { await this.expireNow(deal, 'system'); ids.push(deal.id); } }); }
    return ids;
  }
  private async expireNow(deal: Deal, actor: string): Promise<void> {
    if (!PRE_SETTLING_EXPIRABLE.has(deal.state)) return;
    // Reconcilia com o CONTRATO antes de expirar: legs pagas on-chain que o portal não marcou passam
    // a FINAL — senão o reembolso abaixo não as cobre e os fundos ficam presos (incidente do WETH).
    await this.reconcileFundingFromChain(deal, actor).catch(() => { /* RPC transitório: segue com o estado conhecido */ });
    metrics.invariantViolations.inc({ kind: 'expired' }); await this.transition(deal, 'EXPIRED', actor, { validSignatures: deal.validSignatures, required: deal.requiredSignatures });
    if (deal.participants.some(p => p.funding === 'FINAL')) { await this.transition(deal, 'REFUNDING', 'system'); await this.refundAll(deal, 'keeper', false); }
  }
  /**
   * RECONCILIAÇÃO on-chain (auditoria 2026-10-20): o estado real do swap é o do CONTRATO, não o do
   * portal. O pagamento (signV2) entra no contrato, mas o portal só marcava o funding `FINAL` numa
   * re-checagem posterior do /approvals que pode nunca rodar (aba fechada, turno expirado) — e aí a
   * leg paga ficava invisível ao reembolso automático, prendendo os fundos (incidente do WETH).
   * Aqui lemos `getDealState` de cada leg e marcamos `FINAL` o que já está depositado on-chain.
   * Devolve se TODAS as legs que exigem funding estão depositadas (→ pode completar) e se ALGUMA está.
   */
  private async reconcileFundingFromChain(deal: Deal, actor: string): Promise<{ allFunded: boolean; anyFunded: boolean; partialBtc: number[] }> {
    const t = deal.terms; if (!t) return { allFunded: false, anyFunded: false, partialBtc: [] };
    const stateByChain = new Map<Network, OnChainDealState | null>();
    const stateOf = async (chain: Network): Promise<OnChainDealState | null> => {
      if (!stateByChain.has(chain)) stateByChain.set(chain, await this.d.adapters.require(chain, this.envOf(deal)).getDealState(deal.id).catch(() => null));
      return stateByChain.get(chain) ?? null;
    };
    let allFunded = true, anyFunded = false; const partialBtc: number[] = [];
    for (const leg of t.legs) {
      const p = deal.participants.find(x => x.role === leg.from); if (!p?.fundingRequired) continue;
      const st = await stateOf(leg.escrowChain);
      if (st?.deposits[leg.index]) { anyFunded = true; if (p.funding !== 'FINAL') { p.funding = 'FINAL'; await this.persist(deal, 'funding.reconciled', actor, { role: leg.from, legIndex: leg.index, chain: leg.escrowChain }); } }
      else { allFunded = false;
        // Cofre BTC com saldo PARCIAL (seenBase > 0 mas abaixo do exigido → não virou FINAL): candidato
        // a varredura de recuperação. Vazio (seenBase ausente/0) NÃO entra — preserva o "no-op se nunca financiada".
        if (leg.mode === 'HTLC' && leg.escrowChain === 'bitcoin' && st?.seenBase && BigInt(st.seenBase) > 0n) partialBtc.push(leg.index);
      }
    }
    return { allFunded, anyFunded, partialBtc };
  }

  /** Reembolso permissionless: o keeper relaya; o depositante pode chamar o contrato diretamente (RL-021). */
  private async refundAll(deal: Deal, actor: string, cancelled: boolean): Promise<void> {
    const t = deal.terms; if (!t) return; let allDone = true;
    for (const leg of t.legs) { const p = deal.participants.find(x => x.role === leg.from) as Deal['participants'][number];
      // Varre pernas FINAL (reconciliadas) E pernas BTC HTLC SUBFINANCIADAS (saldo parcial que nunca
      // virou FINAL) — senão um depósito abaixo do exigido ficava preso. Demais não-FINAL seguem puladas.
      const isPartialBtc = p.funding !== 'FINAL' && leg.mode === 'HTLC' && leg.escrowChain === 'bitcoin';
      if (p.funding !== 'FINAL' && !isPartialBtc) continue;
      // GUARD de reexecução (auditoria 2026-10-19): leg já reembolsada nesta vida da deal nunca
      // re-executa o adapter — mesmo que uma detecção tardia de depósito re-marque FINAL. A defesa
      // final continua on-chain (EVM máquina de estados; BTC UTXO de gasto único), isto é o cinto.
      if (deal.refunds.some(r => r.legIndex === leg.index && r.status === 'REFUNDED')) { p.funding = 'PENDING'; continue; }
      try { const a = this.d.adapters.require(leg.escrowChain, this.envOf(deal)); const tx = await a.refund(deal.id, leg.index); p.funding = 'PENDING'; deal.refunds.push({ role: leg.from, legIndex: leg.index, status: 'REFUNDED', txRef: tx.ref }); await this.persist(deal, 'refunded', actor, { role: leg.from, legIndex: leg.index, tx: tx.ref }); }
      catch (e) { const msg = String((e as Error).message ?? e);
        // Cofre BTC parcial VAZIO (nada depositado): nada a devolver — não vira pendência (evita retry eterno).
        if (isPartialBtc && /nada depositado|não financiado|sem fundos|sem UTXO/i.test(msg)) continue;
        allDone = false; metrics.adapterErrors.inc({ chain: leg.escrowChain, op: 'refund' });
        // IDEMPOTÊNCIA (incidente 2026-11-28: ~1,19M eventos `refund.pending` para 124 deals — o
        // banco foi a 1,3 GB): só REGISTRA a pendência na PRIMEIRA falha da leg. Como refundAll roda a
        // cada tick de reconciliação enquanto a leg não devolve, sem esta guarda cada tick empilhava
        // outra entrada em `refunds` e persistia um evento novo — crescimento ilimitado. A defesa
        // on-chain (máquina de estados EVM / UTXO BTC de gasto único) continua sendo o cinto.
        if (!deal.refunds.some(r => r.legIndex === leg.index && r.status === 'PENDING')) { deal.refunds.push({ role: leg.from, legIndex: leg.index, status: 'PENDING', txRef: null, error: msg.slice(0, 300) }); await this.persist(deal, 'refund.pending', actor, { role: leg.from, error: msg }); } }
    }
    if (allDone && deal.state === 'REFUNDING') await this.transition(deal, 'REFUNDED', 'system');
    if (allDone && cancelled) logger.info({ dealId: deal.id }, 'depósitos devolvidos após cancelamento');
  }
  /** Reprocessa reembolsos pendentes (recuperação após falha de RPC). */
  async retryRefunds(dealId: string): Promise<Deal> { return this.withDeal(dealId, async deal => {
    // BLOCKED com reembolso PENDENTE (incidente mainnet op 3, 2026-11-02): a validação da liquidação
    // falhou (ex.: expirada no meio), refundAll marcou PENDING, mas a deal ficou em BLOCKED — fora
    // dos filtros do cron (REFUNDING no retry, EXPIRED na recuperação) e o reembolso nunca engatava
    // (ETH do Comprador preso no escrow). BLOCKED→REFUNDING é transição legal: destrava e segue.
    if (deal.state === 'BLOCKED' && deal.refunds.some(r => r.status === 'PENDING')) await this.transition(deal, 'REFUNDING', 'system');
    // NÃO limpar as pendências aqui (incidente 2026-11-28): o filtro antigo apagava os PENDING antes de
    // refundAll, que então re-emitia um evento `refund.pending` por leg A CADA TICK do cron → ~1,19M eventos
    // para 124 deals. refundAll já re-tenta legs pendentes sozinho (só pula as REFUNDED; `p.funding`
    // permanece FINAL após falha), então manter os PENDING deixa a guarda de idempotência de refundAll agir.
    if (deal.state !== 'REFUNDING') return deal; await this.refundAll(deal, 'keeper', false); return deal; }); }

  /**
   * CURA de fundos presos (incidente refund BTC 2026-10-22): a reconciliação de `expireNow` é
   * ONE-SHOT e exige `confirmations` confirmações, mas a janela de turno (~5 min) vence muito antes
   * do lock BTC confirmar (signet ~30 min p/ 3 confs). Um depósito que confirma DEPOIS da expiração
   * nunca era reconciliado: a deal parava em EXPIRED, jamais ia a REFUNDING e o loop de retry
   * (condicionado a REFUNDING) nunca engatava — fundos presos no HTLC sem caminho de volta. Aqui
   * relemos o on-chain de uma deal EXPIRED e, se o funding apareceu, abrimos o reembolso
   * (EXPIRED→REFUNDING é transição legal). NÃO liquida nada: devolve fundos de uma deal MORTA, sem
   * ferir a invariante N/N. O refund BTC ainda respeita o timelock CSV — se imaturo, fica PENDING e
   * o retry periódico o completa quando o CSV vencer. */
  async recoverExpiredFunding(dealId: string): Promise<Deal> {
    return this.withDeal(dealId, async deal => {
      if (deal.state !== 'EXPIRED') return deal;
      const { anyFunded, partialBtc } = await this.reconcileFundingFromChain(deal, 'system');
      // Recupera se há perna FINAL (reconciliada) OU cofre BTC PARCIAL (subfinanciado com saldo): sem
      // o segundo, um depósito abaixo do exigido ficava preso pra sempre (refundAll só cobria FINAL).
      const sweepable = partialBtc.filter(i => !deal.refunds.some(r => r.legIndex === i && r.status === 'REFUNDED'));
      if (!anyFunded && !sweepable.length) return deal;
      await this.transition(deal, 'REFUNDING', 'system');
      await this.refundAll(deal, 'keeper', false);
      return deal;
    });
  }

  /** Fachada estreita para o Settlement Engine (não expõe criação/assinatura). */
  mutator(): DealMutator { return { withDeal: (id, fn) => this.withDeal(id, fn), transition: (d, to, a, p) => this.transition(d, to, a, p), persist: (d, t, a, p) => this.persist(d, t, a, p), refundAll: (d, a) => this.refundAll(d, a, false) }; }

  /* ---------- helpers ---------- */
  private assertNotTerminal(deal: Deal): void { if (TERMINAL_STATES.has(deal.state) || deal.state === 'BLOCKED') throw new DomainError('DEAL_TERMINAL', `Deal em estado terminal ${deal.state}`); }
  private assertCreator(deal: Deal, actor: string): void { if (deal.createdBy.toLowerCase() !== actor.toLowerCase()) throw new DomainError('FORBIDDEN', 'apenas o criador'); }
  async get(dealId: string): Promise<Deal> { const d = await this.d.store.getDeal(dealId); if (!d) throw new DomainError('DEAL_NOT_FOUND', 'Deal não encontrada'); return d; }
  /** Visão filtrada por papel: participantes veem a Deal; segredo HTLC só para o Vendedor. */
  view(deal: Deal, actor: string | null, operator = false): Record<string, unknown> {
    const me = deal.participants.find(p => actor && p.address.toLowerCase() === actor.toLowerCase());
    if (!me && !operator) throw new DomainError('FORBIDDEN', 'não é participante');
    const { htlcPreimage, gasPrepay, ...rest } = deal as Deal & { htlcPreimage?: string };
    // gasPrepay carrega o endereço do keeper (= carteira de fee). Só o PAGADOR (que precisa depositar
    // o gás) e o OPERADOR veem os detalhes; demais participantes e links de visualização pública veem
    // apenas o status — a carteira de fee/keeper não vaza pra contraparte nem pra quem tem o link.
    const gp = gasPrepay ? ((operator || me?.role === gasPrepay.payerRole) ? gasPrepay : { status: gasPrepay.status }) : undefined;
    return { ...rest, ...(gp ? { gasPrepay: gp } : {}), signatures: deal.signatures.map(s => ({ role: s.role, signer: s.signer, status: s.status, receivedAt: s.receivedAt, revision: s.revision })), myRole: me?.role ?? null, ...(me?.role === 'SELLER' && htlcPreimage ? { htlcPreimage } : {}) };
  }
  static assetLabel(a: CanonicalAsset): string { return `${a.code}@${a.network}`; }
}
