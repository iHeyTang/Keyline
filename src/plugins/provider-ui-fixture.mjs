// Node-only integration tests use the same package declarations as the host.
import "../../packages/agent/connectors/provider-test-fixture.mjs";
import { providerUI, providers } from "../../packages/agent/connectors/provider-runtime.ts";
import { setProviderUis } from "./provider-ui.ts";

export const rows = providerUI();
export const metadata = providers.map(({meta}) => meta);
setProviderUis(rows);
