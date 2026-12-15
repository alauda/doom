# 开始 \{#start}

## 创建项目 \{#create}

首先，你可以通过以下命令创建一个新目录：

```bash
mkdir my-docs && cd my-docs
```

执行 `npm init -y` 来初始化一个项目。你可以使用 npm、yarn 或 pnpm 安装 doom:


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

然后通过如下命令创建文件:

```bash
# 创建 docs 目录，默认支持中英文双语
mkdir docs/en && echo '# Hello World' > docs/en/index.md
mkdir docs/zh && echo '# 你好世界' > docs/zh/index.md
```

在 `package.json` 中加上如下的脚本:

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

然后初始化一个配置文件 `doom.config.yml`:

```yaml
title: My Docs
```

同时新建 `tsconfig.json`，内容如下：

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

最后创建 `global.d.ts` 文件，内容如下：

```ts
/// <reference types="@alauda/doom/runtime" />
```

这样你便可以在 `.mdx` 文件中类型安全地使用 doom 提供的全局组件了。

## 命令行工具 \{#cli}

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

更多配置请参考[配置](/usage/configuration.md)

### 启动开发服务 \{#dev}

执行 `yarn dev` 启动开发服务，浏览器会自动打开文档首页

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

### 生产环境构建 \{#build}

执行 `yarn build` 构建生产环境代码，构建完成后会在 `dist` 目录生成静态文件

### 本地预览 \{#serve}

执行 `yarn serve` 预览构建后的静态文件，注意如果使用了 `-b`, `-p` 参数构建，预览时也需要使用 `-b`, `-p` 参数

### 使用脚手架模板 \{#new}

执行 `yarn new` 使用脚手架模板生成项目、模块或文档

### 翻译文档 \{#translate}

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

- `-g, --glob` 参数必填，可以指定需要翻译的文件目录或路径，支持 `glob` 语法，注意参数值必须带引号否则会被命令行解析造成非预期行为。示例：
  1. `yarn translate -g abc xyz`，将把 `<root>/<source>/abc`, `<root>/<source>/xyz`
     目录下的所有文档翻译到 `<root>/<target>/abc`, `<root>/<target>/xyz` 目录下
  2. `yarn translate -g '*'` 将翻译 `<root>/<source>` 下的所有文档文件
- `-C, --copy` 参数可选，是否在目标文件不存在时复制本地路径的资源文件到目标目录，默认为 `false`，即改变资源文件的引用路径为引用源路径。示例：
  - 当启动此参数
    1. `/<source>/abc.jpg` 翻译时将复制 `<root>/public/<source>/abc.jpg` 到 `<root>/public/<target>/abc.jpg`，并修改文档中的引用路径为 `/<target>/abc.jpg`
    2. `<root>/<source>/abc.mdx` 文档中的 `./assets/xyz.jpg` 翻译时将复制 `<root>/<source>/assets/xyz.jpg` 到 `<root>/<target>/assets/xyz.jpg`，图片引用路径保持不变
    3. `<root>/<source>/abc.mdx` 文档中的 `./assets/<source>/xyz.jpg` 翻译时将复制 `<root>/<source>/assets/<source>/xyz.jpg` 到 `<root>/<target>/assets/<target>/xyz.jpg`，并修改文档中的引用路径为 `./assets/<target>/xyz.jpg`
  - 当没有启用此参数：
    1. `/<source>/abc.jpg` 翻译时如果 `<root>/public/<target>/abc.jpg` 已存在，将修改文档中的引用路径为 `/<target>/abc.jpg`，否则保持图片引用路径保持不变
    2. `<root>/<source>/abc.mdx` 文档中的 `./assets/<source>/xyz.jpg` 翻译时，如果 `<root>/<target>/assets/<target>/xyz.jpg` 已存在，将修改文档中的引用路径为 `./assets/<target>/xyz.jpg`，否则将修改为 `../<source>/assets/<target>/xyz.jpg`

:::warning
特殊地，如果使用 `-g '*'` 进行全量翻译，将会对比 `source` 和 `target` 目录文件列表，除 `internalRoutes` 之外的不匹配的 `target` 文件将被自动删除
:::

:::tip
翻译功能须在本地配置 `ALAUDA_OPENAI_BASE_URL` 和 `ALAUDA_OPENAI_API_KEY` 环境变量，请联系各自团队 Leader 获取。Doom 可以在原有模型重试前增加有界等待。`ALAUDA_OPENAI_REJECTION_MAX_RETRIES` 默认允许每次翻译调用或审查追加 6 次重试。`ALAUDA_OPENAI_REJECTION_MAX_WAIT_MS` 默认允许每页累计追加 300000 毫秒等待。`ALAUDA_OPENAI_REJECTION_BASE_DELAY_MS` 默认从 5000 毫秒开始指数退避。`ALAUDA_OPENAI_REJECTION_JITTER_RATIO` 默认是 0.25，用于分散多次请求的重试时间。

Doom 对明确的并发、额度或队列拒绝先等再试，包括 HTTP 429 和明确提示拒绝的 503。HTTP 408、409、普通 503 和其他已知暂时性服务故障也采用这种等待，例如 500、502、504、507，连接重置、超时、响应流中断，以及流内服务错误或过载。HTTP 400、401、403、404、413、422、501、505、506、508、510、511、流内认证或参数错误，以及没有识别出的错误，都直接走 Doom 原有的模型重试。新增等待或重试次数用尽时，也继续原有的 provider 重试和 Doom 的模型调用重试。两层都耗尽后，才按原有处理报告该页失败。

HTTP 507 表示服务端存储不足。网关或上游服务可能在两次请求之间释放空间。如果 507 持续出现，请查看网关与上游日志，检查磁盘可用空间、inode、数据卷或对象存储配额。HTTP 508 表示服务处理资源时发现循环。请根据上游日志定位并修正资源或配置中的循环。

流内 `insufficient_quota` 表示服务因可用配额不足而拒绝请求。相同错误可能来自即将重置的配额窗口，也可能需要人工补款。有界等待给临时额度限制留出恢复时间。余额耗尽时，默认每页最多追加 5 分钟等待，之后按原有模型重试流程处理。错误持续出现时，请检查模型账户余额、计费状态和配额限制。

Doom 按最后一次模型失败记录汇总。限流、额度、并发或队列拒绝使用 `doom-translate:quota-or-concurrency`，已知瞬时故障使用 `doom-translate:transient-gateway`。认证、参数等未触发新增等待的模型错误使用 `doom-translate:deterministic-error`。最终错误会保留模型原文、流内提供的类型和代码，以及这次调用已追加的等待时长。

有效的 `Retry-After`（整数秒或 HTTP 日期）指定未来重试时间时，Doom 在预算允许的情况下至少等待指定时长。默认在指定时长之后最多再加 25% 的随机延时，同时受剩余预算约束。只有预算还能覆盖指定时长以外的延时，抖动才可能错开重试时间。例如，两页都收到 `Retry-After: 300`，且各自都刚好剩余 300 秒预算时，两页都等待 300 秒。0 秒、过去的日期、缺失或无效的响应头使用带抖动的指数退避。如果新增等待超过剩余预算，原有重试会直接接手。每次新增重试都经过共享限流器，等待期间释放名额。

默认每页 5 分钟的新增等待预算由该页各段的翻译、段审查和整页审查共用。六个 13 段页面默认一次处理两页。按三批各 5 分钟估算，新增墙钟等待最多约 15 分钟。按任意交错顺序将六页新增等待相加，上界是 30 分钟。无论是临近预算才恢复，还是持续被拒直到失败，新增等待都受这个上界限制。

原有重试有独立的等待。例如，网关反复返回带 `Retry-After: 60` 的 429，每个翻译调用到第 49 次请求才恢复。一个 13 段页面仅翻译就可能等待约 330.75 分钟。原有重试的等待规则保持不变。六页的新增等待上界另计，模型响应和限流排队也另计。仅原有等待就可能超过翻译步骤的 3 小时超时。
:::

文档中可以使用元数据控制翻译行为

```yaml
i18n:
  title:
    en: DevOps Connectors
  additionalPrompts: '此文中的 Connectors 是专有名词，不要翻译'
  disableAutoTranslation: false
title: DevOps 连接器
```

更多配置请参考[翻译配置](/usage/configuration.md#translate)

### 导出 PDF \{#export}

:::warning
请在执行导出操作前先执行 `yarn build` 构建操作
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

执行 `yarn export` 导出文档为 PDF 文件，注意如果使用了 `-b`, `-p` 参数构建，导出时也需要使用 `-b`, `-p` 参数

导出功能依赖 [`playwright`](https://playwright.dev)，流水线请使用 `build-harbor.alauda.cn/frontend/playwright-runner:doom` 作为依赖安装和文档构建的基础镜像，
本地可以设置如下环境变量加速下载：

```dotenv title=".env.yarn"
PLAYWRIGHT_DOWNLOAD_HOST="https://cdn.npmmirror.com/binaries/playwright"
```

除了全站统一导出完整 pdf 文档外，`doom` 还支持指定入口导出单个 pdf 文件，更多配置请参考[文档导出配置](/usage/configuration.md#export)

### 文档检查 \{#lint}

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

Doom 会检查源文档中翻译时无法拆分的超限内容块。检查读取站点的翻译配置，包括 `translate.segmentHardCap`，并取 lint 文件范围与 `doom translate -g '*'` 源页范围的交集。源语言与 `doom translate` 一样默认为 `en`。如果翻译命令使用 `--source zh`，运行 lint 时请指定 `--translation-source zh`。

未设置 `DOOM_LINT_PR_BASE` 时，超限只产生告警，退出码不变。将它设为拉取请求和目标分支共同祖先的完整 40 位提交 SHA 后，此检查只处理改动页，并将超限报为错误。变量值为空、提交不可用或 Git 无法读取差异时，lint 会失败并给出诊断。合法的空差异通过这项检查。

内部页面、只复制的页面和已禁用自动翻译的页面会跳过检查。即使所有目标译文都已同步，检查仍会处理源页，因为强制重译或新增目标语言时仍要对源页分段。请在报出的行号处拆分超限表格或其他内容块。

`doom lint` 基于 [`ESLint`](https://eslint.org/) 和 [`cspell`](https://cspell.org/)，如果希望在编辑器中拥有更好的体验，可以安装相应的插件 [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) / [CSpell](https://marketplace.visualstudio.com/items?itemName=streetsidesoftware.code-spell-checker)，然后创建相应的配置文件:

- `eslint.config.mjs`:

  ```js
  import doom from '@alauda/doom/eslint'

  export default doom(new URL('docs', import.meta.url))
  ```

- `cspell.config.mjs`:

  ```js
  export { default } from '@alauda/doom/cspell'
  ```

同时我们约定当前工作目录（`CWD`）下 `.cspell` 文件夹用于存放 CSpell 的字典文件，例如你可以创建 `.cspell/k8s.txt`：

```txt
k8s
kubernetes
```

更多配置请参考[文档检查配置](/usage/configuration.md#lint)
