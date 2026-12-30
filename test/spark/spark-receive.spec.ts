import { SPARK_NETWORKS, sparkNetwork } from '../../src/spark/spark-network';
import { receiveStatus } from '../../src/spark/spark-receive';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { BOLT11_SPEC, BOLT11_TIMESTAMP, bech32String, bolt11Invoice, expiryField } from './bolt11.fixtures';

const PAID_AT = new Date('2026-12-11T12:00:00.000Z');
const unpaid = { paidAt: null, paymentId: null };

describe('what a receive request says about its invoice', () => {
  it('answers when the invoice of a bolt11 request expires', () => {
    const invoice = bolt11Invoice({ fields: [expiryField(600)] });
    expect(receiveStatus({ method: 'bolt11', paymentRequest: invoice, ...unpaid })).toEqual({
      invoiceExpiresAt: new Date((BOLT11_TIMESTAMP + 600) * 1000).toISOString(),
      paid: false,
      paidAt: null,
    });
    // Without an expiry field an invoice is valid for an hour; an invoice in upper case is read as well.
    expect(receiveStatus({ method: 'bolt11', paymentRequest: bolt11Invoice(), ...unpaid }).invoiceExpiresAt).toBe(
      new Date((BOLT11_TIMESTAMP + 3600) * 1000).toISOString(),
    );
    expect(
      receiveStatus({ method: 'bolt11', paymentRequest: BOLT11_SPEC.coffee.toUpperCase(), ...unpaid }).invoiceExpiresAt,
    ).toBe(new Date((1496314658 + 60) * 1000).toISOString());
  });

  it('answers no expiry before the invoice exists, and for text the decoder does not read', () => {
    for (const paymentRequest of [null, '', 'lnbc1', bech32String('lnbc', 200)]) {
      expect(receiveStatus({ method: 'bolt11', paymentRequest, ...unpaid })).toEqual({
        invoiceExpiresAt: null,
        paid: false,
        paidAt: null,
      });
    }
  });

  it('answers a bolt11 request as paid once a payment of its invoice is stored', () => {
    const invoice = bolt11Invoice();
    expect(receiveStatus({ method: 'bolt11', paymentRequest: invoice, paidAt: PAID_AT, paymentId: 'p1' })).toEqual({
      invoiceExpiresAt: new Date((BOLT11_TIMESTAMP + 3600) * 1000).toISOString(),
      paid: true,
      paidAt: PAID_AT.toISOString(),
    });
  });

  it('answers neither an expiry nor paid for a Spark address', () => {
    for (const paymentRequest of [null, VALID_SPARK_ADDRESS, bolt11Invoice()]) {
      expect(receiveStatus({ method: 'sparkAddress', paymentRequest, ...unpaid })).toEqual({
        invoiceExpiresAt: null,
        paid: null,
        paidAt: null,
      });
    }
  });
});

describe('the Spark network of this service', () => {
  it('is mainnet', () => {
    expect(sparkNetwork()).toBe(SPARK_NETWORKS[0]);
    expect(sparkNetwork()).toEqual({ name: 'mainnet', addressHrps: ['spark'], invoicePrefix: 'lnbc' });
  });
});
