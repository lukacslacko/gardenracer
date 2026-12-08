// Saves / restores the garden's wear (GroundSim persistent fields) in IndexedDB. STUB (owner: ground-sim agent).
import type { GroundSim } from '../ground/GroundSim';

export class GroundPersistence {
  constructor(private readonly ground: GroundSim) {}

  /** Restore saved state into the GroundSim. Resolves true if something was loaded. */
  async load(): Promise<boolean> {
    void this.ground;
    return false;
  }

  async save(): Promise<void> {}

  async clear(): Promise<void> {}

  /** Periodic autosave + save on page hide. */
  startAutoSave(_intervalS = 20): void {}
}
