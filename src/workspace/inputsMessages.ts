/**
 * Message contract between the input-form webview and its host, and the
 * `InputSpec` shape the bridge's `--inspect-inputs` mode emits (one entry per
 * pynecore `InputData`). The form and the contract live in PyneUI.
 */
import type { InputsPayload, InputValue } from '@pynesys/pyne-ui/inputs';

export type {
  InputSpec,
  InputValue,
  InputsInMessage,
  InputsOutMessage,
  InputsPayload,
  InputsTab,
  PropertyState,
  ScriptStyle,
  StylePlot,
} from '@pynesys/pyne-ui/inputs';

/**
 * Whether a save holds the input values and properties the form was filled with:
 * then only the style changed, which the chart redraws without a new run.
 */
export function sameValues(
  payload: InputsPayload,
  values: Record<string, InputValue>,
  properties: Record<string, InputValue> | undefined
): boolean {
  const defaults = new Map(payload.inputs.map((spec) => [spec.name, spec.defval]));
  return Object.entries(values).every(([name, value]) => (payload.values[name] ?? defaults.get(name)) === value) &&
    Object.entries(properties ?? {}).every(([name, value]) => payload.properties?.[name]?.value === value);
}
