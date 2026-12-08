// Top-down map of the garden where the player marks gates between obstacles. STUB (owner: track agent).
import type { TrackDef } from '../core/types';
import type { GroundSim } from '../ground/GroundSim';
import type { TrackStore } from './TrackStore';

export class TrackEditor {
  isOpen = false;
  /** called when the user activates / edits a track */
  onTrackChanged: ((t: TrackDef | null) => void) | null = null;
  /** called when the editor opens/closes (Game disables driving input while open) */
  onOpenChange: ((open: boolean) => void) | null = null;

  constructor(_container: HTMLElement, _ground: GroundSim, _store: TrackStore) {}

  open(): void {
    this.isOpen = true;
    this.onOpenChange?.(true);
  }

  close(): void {
    this.isOpen = false;
    this.onOpenChange?.(false);
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  /** live car marker on the map */
  setCar(_x: number, _z: number, _yaw: number): void {}

  update(_dt: number): void {}
}
