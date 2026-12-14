/**
 * What made the sound. Instruments articulate differently: a soft-tongued trumpet or a détaché
 * violin re-attacks with barely a level change, so it needs a lower articulation threshold than a
 * voice, whose wobble and breathiness throw up many near-miss candidates.
 */
export type SourceProfile = 'voice' | 'wind' | 'bowed' | 'plucked'
export type SourceSetting = SourceProfile | 'auto'

export interface ProfileParams {
  /** Floor of the per-take articulation threshold (`calibrate`). */
  minBoundaryP: number
}

// plucked stays at 0.5: on a real keyboard take, piano beating scored 0.32–0.39
export const PROFILES: Record<SourceProfile, ProfileParams> = {
  voice: { minBoundaryP: 0.5 },
  wind: { minBoundaryP: 0.3 },
  bowed: { minBoundaryP: 0.4 },
  plucked: { minBoundaryP: 0.5 },
}

export const SOURCE_LABELS: Record<SourceSetting, string> = {
  auto: 'Auto',
  voice: 'Voice',
  wind: 'Wind / brass',
  bowed: 'Strings (bowed)',
  plucked: 'Piano / guitar',
}
