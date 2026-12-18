# Private Plugins (`plugins/`)

This directory is reserved for your organization-specific or private E2E test plugins.

- All subdirectories under `plugins/*` are **ignored by `.gitignore`** so internal hosts, certificates, credentials, and business scenarios are never committed to the open-source repository.
- You can also load plugins from any external directory (for example, inside your private business repository) by setting:
  ```powershell
  $env:ACTORPROOF_PLUGIN_DIRS = "D:\my-company-repo\e2e-plugins"
  ```

## Minimal Plugin Contract

Create `plugins/<your-project>/plugin.ts` exporting `plugin`:

```ts
import type { TestPlugin } from "../../contracts.ts";

export const plugin: TestPlugin = {
  name: "my-app",
  description: "E2E plugin for my-app",
  list() {
    return [
      {
        id: "APP-001",
        name: "smoke",
        mode: "write",
        roles: ["A"],
        needsUi: false,
        description: "Basic workflow check",
      },
    ];
  },
  async run(options) {
    // Execute your scenarios via core/kit.ts or custom runner
    return true;
  },
};
```

Then run:

```bash
npm run list
npm run run -- my-app
```
