import { EvmFlights } from '../../../src/sync/evm/evm-flights';

describe('the payments a job works on at the same time', () => {
  it('are as many as there is room for, and each that lands says so', async () => {
    const landed = jest.fn();
    const flights = new EvmFlights(2, landed);
    let open: () => void;
    flights.launch('slow', () => new Promise((resolve) => (open = resolve)));
    flights.launch('quick', async () => undefined);
    expect([flights.free, flights.ids]).toEqual([0, ['slow', 'quick']]);
    await new Promise((resolve) => setImmediate(resolve));
    expect([flights.free, flights.ids]).toEqual([1, ['slow']]);
    expect(landed).toHaveBeenCalledTimes(1);
    open();
    await flights.landed();
    expect(landed).toHaveBeenCalledTimes(2);
  });

  it('fail the next run with a defect, once', async () => {
    const flights = new EvmFlights(1, () => undefined);
    flights.launch('1', () => Promise.reject(new Error('a defect')));
    await flights.landed();
    expect(() => flights.rethrow()).toThrow('a defect');
    expect(() => flights.rethrow()).not.toThrow();
  });

  it('all land before the stop is over, and none starts or wakes anything after it', async () => {
    const landed = jest.fn();
    const flights = new EvmFlights(2, landed);
    const steps: string[] = [];
    let open: () => void;
    flights.launch('1', async () => {
      await new Promise<void>((resolve) => (open = resolve));
      steps.push('written');
    });
    await Promise.resolve();
    const stopped = flights.stop().then(() => steps.push('stopped'));
    expect(flights.free).toBe(0);
    open();
    await stopped;
    expect(steps).toEqual(['written', 'stopped']);
    expect(landed).not.toHaveBeenCalled();
  });
});
