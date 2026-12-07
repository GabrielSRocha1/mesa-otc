/**
 * Regressão do incidente 2026-11-28: um refund que falha a cada tick de reconciliação emitia um
 * evento `refund.pending` POR TICK — ~1,19M eventos para 124 deals, inflando o banco a 1,3 GB.
 * A causa somava duas coisas: refundAll re-empilhava a pendência a cada erro, e retryRefunds
 * APAGAVA os PENDING antes de chamar refundAll (anulando qualquer dedup). O fix torna a emissão
 * idempotente: UMA pendência por perna, independente de quantas vezes o cron reprocessa.
 */
import { describe, it, expect } from 'vitest';
import { makeApp, prepareDeal, solWallet, type Parts } from './helpers.js';

describe('Reembolso · idempotência do refund.pending', () => {
  it('refund que falha sempre emite UM refund.pending por perna, não um por tick', async () => {
    const { app, clock } = await makeApp({ autoSettle: false });
    const parts: Parts = { SELLER: solWallet(), BUYER: solWallet(), PAYMASTER_1: solWallet() };
    const d = await prepareDeal(app, parts); // 2 pernas: SOL (Vendedor) e USDC (Comprador)
    await app.deals.open(d.id, parts.SELLER.address);
    await app.deals.fund(d.id, 'SELLER', parts.SELLER.address);
    await app.deals.fund(d.id, 'BUYER', parts.BUYER.address);

    // Força o refund on-chain a FALHAR sempre (RPC/contrato indisponível).
    app.adapters.require('solana').refund = async () => { throw new Error('RPC indisponível (simulado)'); };

    // Expira → REFUNDING; refundAll tenta as 2 pernas, ambas falham.
    clock.advance(10 * 86400 * 1000);
    await app.deals.expireDue();
    expect((await app.deals.get(d.id)).state).toBe('REFUNDING');

    // O cron reprocessa pendências a cada tick — simulamos 8 ticks.
    for (let i = 0; i < 8; i++) await app.deals.retryRefunds(d.id);

    const pendingEvents = (await app.store.listDealEvents(d.id)).filter(e => e.type === 'refund.pending');
    expect(pendingEvents.length).toBe(2); // uma por perna — NÃO 2 × 9 ticks

    // E o array de refunds fica limitado: no máximo uma PENDING por perna (não cresce sem limite).
    const pend = (await app.deals.get(d.id)).refunds.filter(r => r.status === 'PENDING');
    expect(pend.length).toBeLessThanOrEqual(2);
    await app.close();
  }, 120_000);
});
