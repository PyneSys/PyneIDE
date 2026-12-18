/**
 * Input-form webview: PyneUI's inputs form in a VS Code webview. The host fills
 * it from the script's `.toml` and writes the saved values back there.
 */
import { vscodeHost } from '@pynesys/pyne-ui/host';
import { mountInputsForm, type InputsInMessage, type InputsOutMessage } from '@pynesys/pyne-ui/inputs';
import { installVscodeTheme } from '@pynesys/pyne-ui/theme';
import { installTooltips } from '@pynesys/pyne-ui/tooltip';

// The form and the tooltips style themselves with PyneUI's theme tokens
installVscodeTheme();
installTooltips();

mountInputsForm(document.body, vscodeHost<InputsOutMessage, InputsInMessage>());
