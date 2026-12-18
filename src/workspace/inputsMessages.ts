/**
 * Message contract between the input-form webview and its host, and the
 * `InputSpec` shape the bridge's `--inspect-inputs` mode emits (one entry per
 * pynecore `InputData`). The form and the contract live in PyneUI.
 */
export type {
  InputSpec,
  InputValue,
  InputsInMessage,
  InputsOutMessage,
  InputsPayload,
  InputsTab,
  PropertyState,
} from '@pynesys/pyne-ui/inputs';
