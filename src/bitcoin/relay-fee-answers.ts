import { Injectable, Module } from '@nestjs/common';

/** A request that waits for the answer to its question. */
type Waiting = { blockchain: string; id: bigint; end: () => void };

/**
 * Wakes the requests of this process that wait for the sync service to read the lowest fee rate the node relays
 * (`BitcoinSendStore.relayFeeNow`). The one `LISTEN` connection of the process hands it the notifications
 * (`LiveEventsHub`), so a waiting request asks the database nothing meanwhile. It only says when to read: the value and
 * whether it answers the question come from the database.
 */
@Injectable()
export class RelayFeeAnswers {
  /** The newest question answered, by blockchain: an answer can arrive before its request begins to wait. */
  private readonly answered = new Map<string, bigint>();
  private readonly waiting = new Set<Waiting>();

  /** Takes one payload of `RELAY_FEE_ANSWER_CHANNEL`; one that is no `<blockchain>:<id>` is ignored. */
  notify(payload: string | undefined): void {
    const [, blockchain, digits] = /^(\w+):(\d+)$/.exec(payload ?? '') ?? [];
    if (blockchain === undefined) {
      return;
    }
    const id = BigInt(digits);
    this.answered.set(blockchain, id);
    for (const entry of this.waiting) {
      if (entry.blockchain === blockchain && entry.id <= id) {
        entry.end();
      }
    }
  }

  /** Resolves once the question `id` of the blockchain is answered, or after `waitMs`. */
  async until(blockchain: string, id: string, waitMs: number): Promise<void> {
    const asked = BigInt(id);
    if ((this.answered.get(blockchain) ?? -1n) >= asked) {
      return;
    }
    await new Promise<void>((resolve) => {
      const entry: Waiting = {
        blockchain,
        id: asked,
        end: () => {
          clearTimeout(timer);
          this.waiting.delete(entry);
          resolve();
        },
      };
      const timer = setTimeout(() => entry.end(), waitMs);
      this.waiting.add(entry);
    });
  }
}

/** The one {@link RelayFeeAnswers} of the application: the listener feeds the instance the Bitcoin routes wait on. */
@Module({ providers: [RelayFeeAnswers], exports: [RelayFeeAnswers] })
export class RelayFeeAnswersModule {}
