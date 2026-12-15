# Getting Started \{#start}

## Creating a Project \{#create}

First, you can create a new directory with the following command:

```bash
mkdir my-docs && cd my-docs
```

Run `npm init -y` to initialize a project. You can use npm, yarn, or pnpm to install doom:


```sh [npm]
npm install -D @alauda/doom typescript
```

```sh [yarn]
yarn add -D @alauda/doom typescript
```

```sh [pnpm]
pnpm add -D @alauda/doom typescript
```

```sh [bun]
bun add -D @alauda/doom typescript
```

```sh [deno]
deno add -D npm:@alauda/doom npm:typescript
```

Then create the files with the following commands:

```bash
# Create the docs directory, bilingual support for Chinese and English is enabled by default
mkdir docs/en && echo '# Hello World' > docs/en/index.md
mkdir docs/zh && echo '# 你好世界' > docs/zh/index.md
```

Add the following scripts to `package.json`:

```json
{
  "scripts": {
    "dev": "doom dev",
    "build": "doom build",
    "new": "doom new",
    "serve": "doom serve",
    "translate": "doom translate",
    "export": "doom export"
  }
}
```

Then initialize a configuration file `doom.config.yml`:

```yaml
title: My Docs
```

At the same time, create a new `tsconfig.json` with the following content:

```jsonc
{
  "compilerOptions": {
    "jsx": "react-jsx",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "resolveJsonModule": true,
    "skipLibCheck": true,
    "strict": true,
    "target": "ESNext",
  },
  "mdx": {
    "checkMdx": true,
  },
}
```

Finally, create a `global.d.ts` file with the following content:

```ts
/// <reference types="@alauda/doom/runtime" />
```

This way, you can use the global components provided by doom in `.mdx` files with type safety.

## CLI Tool \{#cli}

```bash
doom -h

# output
Usage: doom [options] [command]

Doctor Doom making docs.

Options:
  -V, --version                       output the version number
  -c, --config <config>               Specify the path to the config file
  -v <version>                        Specify the version of the documentation, can also be `unversioned` or `unversioned-x.y`
  -b, --base <base>                   Override the base of the documentation
  -p, --prefix <prefix>               Specify the prefix of the documentation base
  -f, --force [boolean]               Force to
                                      1. fetch latest reference remotes or scaffolding templates, otherwise use local cache
                                      2. translate ignore hash equality check and original text (default: false)
  -i, --ignore [boolean]              Ignore internal routes (default: false)
  -d, --download [boolean]            Display download pdf link on nav bar (default: false)
  -e, --export [boolean]              Run or build in exporting PDF mode, `apis/**` and `*/apis/**` routes will be ignored automatically (default: false)
  -I, --include <language...>         Include **only** the specific language(s), `en ru` for example
  -E, --exclude <language...>         Include all languages except the specific language(s), `ru` for example
  -o, --out-dir <path>                Override the `outDir` defined in the config file or the default `dist/{base}/{version}`, the resulting path will be `dist/{outDir}/{version}`
  -r, --redirect <enum>               Whether to redirect to the locale closest to `navigator.language` when the user visits the site, could be `auto`, `never` or `only-default-lang` (default: "only-default-lang")
  -R, --edit-repo [boolean|url|lang]  Whether to enable or override the `editRepoBaseUrl` config feature, `https://github.com/` prefix could be omitted; if a language code is provided, all other languages will use the same repo but with the language code as sub-path (default: false)
  -a, --algolia [boolean|alauda]      Whether to enable or use the alauda (docs.alauda.io) preset for Algolia search (default: false)
  -S, --site-url                      Whether to enable the siteUrl for sitemap generation (default: false)
  -n, --no-open                       Do not open the browser after starting the server
  --lang <language>                   Specify the language of the documentation
  -h, --help                          display help for command

Commands:
  dev [options] [root]                Start the development server
  build [root]                        Build the documentation
  preview|serve [options] [root]      Preview the built documentation
  new [template]                      Generate scaffolding from templates
  translate [options] [root]          Translate the documentation
  export [options] [root]             Export the documentation as PDF, `apis/**` and `*/apis/**` routes will be ignored automatically
  lint [options] [root]               Lint the documentation
  help [command]                      display help for command
```

For more configuration, see [Configuration](/en/usage/configuration.md)

### Start the Development Server \{#dev}

Run `yarn dev` to start the development server, and the browser will automatically open the documentation home page

```sh
doom dev -h

# output
Usage: doom dev [options] [root]

Start the development server

Arguments:
  root                      Root directory of the documentation

Options:
  -H, --host [host]         Dev server host name
  -P, --port [port]         Dev server port number
  -l, --lazy [boolean]      Whether to enable `lazyCompilation` which could improve the compilation performance (default: true)
  --no-lazy                 Do not enable `lazyCompilation`
  -h, --help                display help for command
```

### Production Build \{#build}

Run `yarn build` to build the production code. After the build is complete, static files will be generated in the `dist` directory.

### Local Preview \{#serve}

Run `yarn serve` to preview the built static files. Note that if you built with the `-b`, `-p` parameters, you also need to use the `-b`, `-p` parameters when previewing.

### Use Scaffold Templates \{#new}

Run `yarn new` to generate a project, module, or documentation using scaffold templates.

### Translate Documentation \{#translate}

```bash
doom translate -h

# output
Usage: doom translate [options] [root]

Translate the documentation

Arguments:
  root                     Root directory of the documentation

Options:
  -s, --source <language>  Document source language, one of en, zh, ru (default: "en")
  -t, --target <language>  Document target language, one of en, zh, ru (default: "zh")
  -g, --glob <path...>     Glob patterns of source dirs/files to translate
  -C, --copy [boolean]     Whether to copy relative assets to the target directory instead of following links (default: false)
  -h, --help               display help for command
```

- The `-g, --glob` parameter is required. You can specify the file directories or paths to translate. It supports `glob` syntax. Note that the parameter value must be enclosed in quotes, otherwise it will be parsed by the command line and may cause unexpected behavior. Examples:
  1. `yarn translate -g abc xyz` will translate all documentation under the `<root>/<source>/abc` and `<root>/<source>/xyz`
     directories to `<root>/<target>/abc` and `<root>/<target>/xyz`
  2. `yarn translate -g '*'` will translate all documentation files under `<root>/<source>`
- The `-C, --copy` parameter is optional. It controls whether local asset files are copied to the target directory when the target file does not exist. The default is `false`, which means the reference path of the asset file is changed to point to the source path. Examples:
  - When this parameter is enabled:
    1. Translating `/<source>/abc.jpg` will copy `<root>/public/<source>/abc.jpg` to `<root>/public/<target>/abc.jpg`, and update the reference path in the document to `/<target>/abc.jpg`
    2. Translating `./assets/xyz.jpg` in `<root>/<source>/abc.mdx` will copy `<root>/<source>/assets/xyz.jpg` to `<root>/<target>/assets/xyz.jpg`, and the image reference path remains unchanged
    3. Translating `./assets/<source>/xyz.jpg` in `<root>/<source>/abc.mdx` will copy `<root>/<source>/assets/<source>/xyz.jpg` to `<root>/<target>/assets/<target>/xyz.jpg`, and update the reference path in the document to `./assets/<target>/xyz.jpg`
  - When this parameter is not enabled:
    1. When translating `/<source>/abc.jpg`, if `<root>/public/<target>/abc.jpg` already exists, the reference path in the document will be changed to `/<target>/abc.jpg`; otherwise, the image reference path remains unchanged
    2. When translating `./assets/<source>/xyz.jpg` in `<root>/<source>/abc.mdx`, if `<root>/<target>/assets/<target>/xyz.jpg` already exists, the reference path in the document will be changed to `./assets/<target>/xyz.jpg`; otherwise, it will be changed to `../<source>/assets/<target>/xyz.jpg`

:::warning
In particular, if you use `-g '*'` for a full translation, the file lists in the `source` and `target` directories will be compared. Any mismatched `target` files except for `internalRoutes` will be deleted automatically.
:::

:::tip
Configure the `ALAUDA_OPENAI_BASE_URL` and `ALAUDA_OPENAI_API_KEY` environment variables locally to translate documentation. Contact your team lead for the values. Doom can add a bounded wait before its existing model retries. `ALAUDA_OPENAI_REJECTION_MAX_RETRIES` defaults to six added retries per translation call or judge reading. `ALAUDA_OPENAI_REJECTION_MAX_WAIT_MS` defaults to 300000 milliseconds of added waiting per page. `ALAUDA_OPENAI_REJECTION_BASE_DELAY_MS` starts exponential backoff at 5000 milliseconds by default. `ALAUDA_OPENAI_REJECTION_JITTER_RATIO` defaults to 0.25 and spreads retries over time.

Doom waits and retries explicit concurrency, quota, and queue refusals, including HTTP 429 and 503 responses that describe a refusal. It also waits before retrying known temporary failures, such as HTTP 408, 409, 500, 502, an ordinary 503, 504, and 507, connection resets, timeouts, interrupted streams, and in-stream server errors or overload. HTTP 400, 401, 403, 404, 413, 422, 501, 505, 506, 508, 510, and 511, in-stream authentication or request errors, and unrecognized failures go directly to Doom's existing model retries. Those retries also take over when the added retry count or waiting budget runs out. Doom reports a page failure after the existing provider and model-call retries are exhausted.

HTTP 507 indicates insufficient server storage. The gateway or upstream service may free capacity between attempts. If 507 persists, check gateway and upstream logs, free disk space and inodes, and any volume or object storage quotas. HTTP 508 indicates a loop in resource processing. Use the upstream logs to locate and resolve the resource or configuration cycle.

An in-stream `insufficient_quota` error means the service refused a request because the available quota could not cover it. The same error can indicate a temporary quota window or an account that needs funds. Bounded waits give temporary quota restrictions time to clear. If the balance has run out, Doom can add up to five minutes of waiting per page by default before its existing retries take over. Check the model account's balance, billing status, and quota limits if the error persists.

The page summary classifies the final model error. `doom-translate:quota-or-concurrency` identifies a rate, quota, concurrency, or queue refusal. `doom-translate:transient-gateway` identifies known temporary failures. `doom-translate:deterministic-error` identifies failures such as authentication or invalid requests that receive no added wait. The final error includes the original message, the in-stream type and code when supplied, and the added waiting time for that call.

When a valid `Retry-After` (whole seconds or an HTTP date) sets a future retry time, Doom waits at least that long if the added budget allows it. By default, Doom can add up to another 25% of that delay as jitter, subject to the remaining budget. Jitter can stagger retries only when the budget has room beyond the requested delay. For example, two pages that each receive `Retry-After: 300` with exactly 300 seconds left will both wait 300 seconds. A zero-second delay, a past date, or a missing or invalid header uses jittered exponential backoff. If the delay exceeds the remaining budget, the existing retries take over. Each added retry acquires the shared rate limiter again, and sleeping releases the slot.

All translation calls, segment judge readings, and whole-page judge readings for a page share its default five-minute added budget. With six 13-segment pages and the default two pages at a time, three batches of five minutes give an estimated 15 minutes of added wall-clock waiting. The sum of all six page budgets gives a 30-minute upper bound for any overlap. The same cap applies when requests recover near the budget limit and when the gateway keeps refusing them.

The existing retries have their own waits. For example, if a gateway returns 429 with `Retry-After: 60` until the 49th request succeeds on each translation call, a 13-segment page can spend about 330.75 minutes waiting on translation alone. Those existing retry delays follow the same schedule. The six-page added budget, model response times, and time in the rate-limit queue are separate. The existing waits alone can exceed a three-hour translation step timeout.
:::

You can use metadata in the documentation to control translation behavior:

```yaml
i18n:
  title:
    en: DevOps Connectors
  additionalPrompts: '此文中的 Connectors 是专有名词，不要翻译'
  disableAutoTranslation: false
title: DevOps 连接器
```

For more configuration, see [Translation Configuration](/en/usage/configuration.md#translate)

### Export PDF \{#export}

:::warning
Please run `yarn build` before performing the export operation.
:::

```sh
doom export -h

# output
Usage: doom export [options] [root]

Export the documentation as PDF, `apis/**` and `*/apis/**` routes will be ignored automatically

Arguments:
  root               Root directory of the documentation

Options:
  -H, --host [host]  Serve host name
  -P, --port [port]  Serve port number (default: "4173")
  -h, --help         display help for command
```

Run `yarn export` to export the documentation as a PDF file. Note that if you built with the `-b`, `-p` parameters, you also need to use the `-b`, `-p` parameters when exporting.

The export feature depends on [`playwright`](https://playwright.dev). In pipelines, use `build-harbor.alauda.cn/frontend/playwright-runner:doom` as the base image for dependency installation and documentation builds. For local development, you can set the following environment variable to speed up downloads:

```dotenv title=".env.yarn"
PLAYWRIGHT_DOWNLOAD_HOST="https://cdn.npmmirror.com/binaries/playwright"
```

In addition to exporting a complete PDF document for the entire site, `doom` also supports exporting a single PDF file from a specified entry point. For more configuration, see [Documentation Export Configuration](/en/usage/configuration.md#export)

### Documentation Linting \{#lint}

```sh
doom lint -h

# output
Usage: doom lint [options] [root]

Lint the documentation

Arguments:
  root                  Root directory of the documentation

Options:
  -g, --glob <path...>  Glob patterns of source dirs/files to lint (default: "**/*.{js,jsx,ts,tsx,md,mdx}")
  --translation-source <language>  Source language for the translation block-size check (default: "en")
  --no-cspell           Disable cspell linting
  -h, --help            display help for command
```

Doom checks source pages for blocks that the translation segmenter cannot split. The check uses the site's translation settings, including `translate.segmentHardCap`. It examines pages selected by both the lint glob and the source enumeration used by `doom translate -g '*'`. The source language defaults to `en`, like `doom translate`. Set `--translation-source zh`, for example, if the translation command uses `--source zh`.

When `DOOM_LINT_PR_BASE` is unset, oversized blocks produce warnings and leave the exit code unchanged. Set it to the full 40-character merge-base commit SHA to check only changed pages and report oversized blocks as errors. An empty value, an unavailable commit, or a Git diff error fails lint with a diagnostic. A valid empty diff passes this check.

The check skips internal pages, pages that Doom only copies, and pages excluded from automatic translation. It checks the source even when all target translations are current, because a forced run or a new target language still needs to split the source. Split oversized tables or other blocks at the reported line.

`doom lint` is based on [`ESLint`](https://eslint.org/) and [`cspell`](https://cspell.org/). If you want a better experience in your editor, you can install the corresponding plugins [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) / [CSpell](https://marketplace.visualstudio.com/items?itemName=streetsidesoftware.code-spell-checker), and then create the corresponding configuration files:

- `eslint.config.mjs`:

  ```js
  import doom from '@alauda/doom/eslint'

  export default doom(new URL('docs', import.meta.url))
  ```

- `cspell.config.mjs`:

  ```js
  export { default } from '@alauda/doom/cspell'
  ```

At the same time, we agree that the `.cspell` folder under the current working directory (`CWD`) is used to store CSpell dictionary files. For example, you can create `.cspell/k8s.txt`:

```txt
k8s
kubernetes
```

For more configuration, see [Documentation Linting Configuration](/en/usage/configuration.md#lint)
