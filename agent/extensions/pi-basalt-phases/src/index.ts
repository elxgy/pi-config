import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Project SWARM — skeleton. Milestone 2 fills this in:
//   basalt-local provider + qwen4-adaptive virtual model (route: direct -> base/scale 0),
//   PhaseStore + basalt_phase entries, lifecycle hooks (headers, context_with_system,
//   compaction handoff, cache-warming suppression), switch_phase tool, /phase /arm,
//   turn_end JSONL telemetry.
// See ~/Projects/SWARM/docs/pi-recon/ for the design.
export default function (_pi: ExtensionAPI) {}
