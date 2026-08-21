/**
 * The controllable transport — the Failure Lab's network dial.
 *
 * Seeded and deterministic, so "fails intermittently and recovers" is a
 * repeatable test rather than an anecdote that happened to work on stage.
 *
 * The important knob is `dropAckRate`. It delivers the batch to the server and
 * then throws the acknowledgement away, which is the single most common real
 * failure on a flaky connection and the one that silently duplicates the user's
 * text if `opId` deduplication is wrong. A transport that only simulated
 * "request failed" would never exercise it.
 */

import type { LoggedOperation } from '@contribution/core';
import type { MockSyncServer } from './mock-server.js';
import type { ServerResponse } from './mock-server.js';

export type NetworkMode = 'online' | 'high-latency' | 'intermittent' | 'lossy-ack' | 'offline';

export interface NetworkProfile {
  readonly mode: NetworkMode;
  readonly latencyMs: number;
  readonly jitterMs: number;
  /** Probability the request never reaches the server at all. */
  readonly failureRate: number;
  /** Probability the request LANDS but the acknowledgement is lost. */
  readonly dropAckRate: number;
  readonly seed: number;
}

export const ONLINE_PROFILE: NetworkProfile = {
  mode: 'online',
  latencyMs: 40,
  jitterMs: 10,
  failureRate: 0,
  dropAckRate: 0,
  seed: 1,
};

export const PROFILES: Readonly<Record<NetworkMode, NetworkProfile>> = {
  online: ONLINE_PROFILE,
  'high-latency': { ...ONLINE_PROFILE, mode: 'high-latency', latencyMs: 1200, jitterMs: 400 },
  intermittent: {
    ...ONLINE_PROFILE,
    mode: 'intermittent',
    latencyMs: 250,
    failureRate: 0.4,
    dropAckRate: 0.2,
  },
  /**
   * Every request LANDS; every acknowledgement is lost.
   *
   * Deterministic rather than probabilistic, so the idempotency property is
   * observable end-to-end. With a seeded `intermittent` profile a short run may
   * happen not to drop an ack at all, and the test then passes without
   * exercising deduplication — which is exactly what was happening.
   */
  'lossy-ack': { ...ONLINE_PROFILE, mode: 'lossy-ack', dropAckRate: 1 },
  offline: { ...ONLINE_PROFILE, mode: 'offline', failureRate: 1 },
};

export interface PushRequest {
  readonly ops: readonly LoggedOperation[];
  readonly baseVersion: number;
}

/** Whether the transport forwards `baseVersion` for the server to check. */
export interface MockTransportBehaviour {
  readonly checkVersion?: boolean;
}

export interface SyncTransport {
  push(request: PushRequest, signal?: AbortSignal): Promise<ServerResponse>;
}

/** Deterministic PRNG (mulberry32). A benchmark or failure scenario that varies
 *  its own randomness cannot be compared against itself. */
export function createRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface MockTransportOptions extends MockTransportBehaviour {
  readonly server: MockSyncServer;
  readonly profile?: NetworkProfile;
  /** Injected so tests contain no timers. Defaults to a real delay. */
  readonly delay?: (ms: number) => Promise<void>;
}

export class MockTransport implements SyncTransport {
  private profile: NetworkProfile;
  private random: () => number;
  private readonly server: MockSyncServer;
  private readonly delay: (ms: number) => Promise<void>;
  private checkVersion: boolean;

  /** Batches that reached the server but whose ack was discarded. Exposed so a
   *  test can assert the difference between "not delivered" and "not acked". */
  private droppedAcks = 0;
  /** Transport calls attempted. Lets a test assert that backoff and conflict
   *  actually STOP sending, rather than only changing a state label. */
  private pushes = 0;

  constructor(options: MockTransportOptions) {
    this.server = options.server;
    this.profile = options.profile ?? ONLINE_PROFILE;
    this.random = createRandom(this.profile.seed);
    this.delay = options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.checkVersion = options.checkVersion ?? false;
  }

  /**
   * Turn `baseVersion` checking on or off at runtime.
   *
   * OFF by default, and that is a deliberate limitation rather than an
   * oversight. Strict version checking is incompatible with at-least-once
   * delivery unless the server tracks a per-client acknowledged version:
   *
   *   1. A batch is delivered and applied; the acknowledgement is lost.
   *   2. The client's `baseVersion` is now permanently stale — it never heard
   *      the version its own operations produced.
   *   3. It resends. A batch of ONLY already-seen operations is fine (see
   *      `MockSyncServer.receive`, which treats that as a pure replay), but a
   *      MIXED batch — old operations plus ones typed since — cannot be
   *      version-checked against anything meaningful, and false-conflicts.
   *
   * Fixing that properly means per-client acked-version tracking on the
   * server, which is real distributed-systems machinery and out of scope here.
   * So checking is exposed as a Failure Lab control: switch it on to make the
   * conflict path reachable and demonstrable, which is what it is for.
   */
  setCheckVersion(enabled: boolean): void {
    this.checkVersion = enabled;
  }

  setProfile(profile: NetworkProfile): void {
    this.profile = profile;
    this.random = createRandom(profile.seed);
  }

  get currentProfile(): NetworkProfile {
    return this.profile;
  }

  get droppedAckCount(): number {
    return this.droppedAcks;
  }

  get pushCount(): number {
    return this.pushes;
  }

  async push(request: PushRequest, signal?: AbortSignal): Promise<ServerResponse> {
    this.pushes += 1;
    const wait = this.profile.latencyMs + this.random() * this.profile.jitterMs;
    await this.delay(wait);

    if (signal?.aborted) {
      return { kind: 'error', retryable: true, message: 'aborted' };
    }

    // Never reached the server. The operations are untouched.
    if (this.random() < this.profile.failureRate) {
      return { kind: 'error', retryable: true, message: `network unreachable (${this.profile.mode})` };
    }

    const response = this.server.receive(
      request.ops,
      this.checkVersion ? request.baseVersion : undefined,
    );

    // Reached the server and was applied — but the client will never hear so.
    // On retry the same opIds arrive again and must be deduplicated.
    if (response.kind === 'ack' && this.random() < this.profile.dropAckRate) {
      this.droppedAcks += 1;
      return { kind: 'error', retryable: true, message: 'acknowledgement lost in transit' };
    }

    return response;
  }
}
