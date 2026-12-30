import { encodeVarInt } from '../../src/bitcoin/psbt-builder';
import { PsbtField, readPsbt, readWitness, writePsbt, writeWitness } from '../../src/bitcoin/ultra/psbt-maps';

/** A transaction of one input and one output, without a witness; `scriptSig` as a signed one has it. */
const transaction = (scriptSig = Buffer.alloc(0), segwit = false): Buffer =>
  Buffer.concat([
    Buffer.from('02000000', 'hex'),
    segwit ? Buffer.from([0, 1]) : Buffer.alloc(0),
    Buffer.from([1]),
    Buffer.alloc(32, 7),
    Buffer.from('00000000', 'hex'),
    Buffer.from([scriptSig.length]),
    scriptSig,
    Buffer.from('fdffffff', 'hex'),
    Buffer.from([1]),
    Buffer.from('e803000000000000', 'hex'),
    Buffer.from([1, 0x6a]),
    segwit ? Buffer.from([1, 1, 5]) : Buffer.alloc(0),
    Buffer.from('00000000', 'hex'),
  ]);

const field = (type: number, value: Buffer, keyData = Buffer.alloc(0)): PsbtField => ({ type, keyData, value });

const psbt = (global: PsbtField[], input: PsbtField[] = [], output: PsbtField[] = []): Buffer =>
  writePsbt({ global, inputs: [input], outputs: [output] });

describe('the maps of a PSBT', () => {
  it('reads what it writes, with values of every length form, the fields in the order of their types', () => {
    const values = [10, 0xfd, 0x10000].map((length, index) => Buffer.alloc(length, index + 1));
    const input = [field(9, values[1]), field(2, values[0], Buffer.alloc(33, 3)), field(0, values[2])];
    const bytes = psbt([field(0, transaction()), field(0xfb, Buffer.alloc(4))], input, [field(1, values[0])]);
    const read = readPsbt(bytes);
    expect(read.transaction.withoutWitness).toEqual(transaction());
    expect(read.inputs).toEqual([[input[2], input[1], input[0]]]);
    expect(read.outputs).toEqual([[field(1, values[0])]]);
    expect(writePsbt(read)).toEqual(bytes);
  });

  const valid = psbt([field(0, transaction())]);
  it.each<[string, Buffer]>([
    ['other magic bytes', Buffer.concat([Buffer.from('70736274fe', 'hex'), valid.subarray(5)])],
    ['nothing after the magic bytes', valid.subarray(0, 5)],
    ['an early end', valid.subarray(0, -1)],
    ['bytes after the last map', Buffer.concat([valid, Buffer.from([0])])],
    ['a length of nine bytes', Buffer.concat([valid.subarray(0, 5), Buffer.from([0xff]), Buffer.alloc(8)])],
    ['no transaction', psbt([field(1, transaction())])],
    ['a transaction under a longer key', psbt([field(0, transaction(), Buffer.from([1]))])],
    ['version 2', psbt([field(0, transaction()), field(0xfb, Buffer.from('02000000', 'hex'))])],
    ['a signed transaction', psbt([field(0, transaction(Buffer.from([0x51])))])],
    ['a transaction with a witness', psbt([field(0, transaction(undefined, true))])],
    ['a transaction that ends early', psbt([field(0, transaction().subarray(0, -1))])],
    ['a key given twice', psbt([field(0, transaction())], [field(3, Buffer.from([1])), field(3, Buffer.from([2]))])],
  ])('refuses %s', (_name, bytes) => {
    expect(() => readPsbt(bytes)).toThrow();
  });
});

describe('a witness', () => {
  it('reads what it writes', () => {
    const items = [Buffer.alloc(0), Buffer.alloc(72, 1), Buffer.alloc(300, 2)];
    expect(readWitness(writeWitness(items))).toEqual(items);
    expect(readWitness(writeWitness([]))).toEqual([]);
  });

  it.each<[string, Buffer]>([
    ['no bytes', Buffer.alloc(0)],
    ['an item that ends early', Buffer.from([1, 5, 1])],
    ['bytes after the last item', Buffer.from([1, 1, 1, 1])],
    ['an item longer than two bytes of length say', Buffer.concat([Buffer.from([1]), encodeVarInt(0x10000)])],
  ])('refuses %s', (_name, bytes) => {
    expect(() => readWitness(bytes)).toThrow();
  });
});
