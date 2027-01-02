import { p2mrAddress, fromHex } from '../../src/waystone/p2mr';
import { WaystoneRegtestService } from '../../src/waystone/waystone-regtest.service';
import { syntheticSpend as KAT } from './vectors/wayscript.json';

// A known answer of POST prepare for a triple key, written from the text of the drafts with the reference implementations
// of the signature schemes, independently of this service (vectors/README.md). The keys are public and worthless.
describe('the known answer of POST prepare', () => {
  const service = new WaystoneRegtestService();
  const answer = service.prepare(KAT.publicKey);
  const verify = (signature: string) =>
    service.verify({
      unsignedTx: answer.spend.unsignedTx,
      prevouts: answer.spend.prevouts,
      inputIndex: 0,
      witness: [signature, answer.leaves[0].script, answer.leaves[0].controlBlock],
    });

  it('has the leaves, the output, the unsigned spend and its sigHash', () => {
    expect(answer.leaves).toEqual(KAT.leaves);
    expect(answer.output).toEqual({
      merkleRoot: KAT.merkleRoot,
      scriptPubKey: KAT.scriptPubKey,
      address: p2mrAddress(fromHex(KAT.merkleRoot), 'bcrt'),
    });
    expect(answer.spend).toEqual({
      unsignedTx: KAT.unsignedTx,
      inputIndex: 0,
      prevouts: [{ amountSats: 100_000, scriptPubKey: KAT.scriptPubKey }],
      leafIndex: 0,
      hashType: 1,
      sigHash: KAT.sigHash,
    });
  });

  it('verifies the known signature through leaf 0 and refuses it with its first byte changed', () => {
    const known = { leafVersion: 0xc2, merkleRoot: KAT.merkleRoot };
    expect(verify(KAT.signature)).toEqual({ valid: true, ...known });
    const first = (parseInt(KAT.signature.slice(0, 2), 16) ^ 0xff).toString(16).padStart(2, '0');
    expect(verify(`${first}${KAT.signature.slice(2)}`)).toEqual({ valid: false, error: 'invalid-signature', ...known });
  });
});
