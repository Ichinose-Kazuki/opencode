export * as ConfigInstructionPlugin from "./instruction.js"

import { define } from "@opencode/plugin/effect/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import path, { join } from "path"
import { Effect, Semaphore, Stream } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Config } from "../../config.js"
import { InstructionDiscovery } from "../../instruction-discovery.js"
import { Instructions } from "../../instructions/index.js"
import { Location } from "../../location.js"

type Loaded =
  | { readonly type: "available"; readonly files: InstructionDiscovery.File[] }
  | { readonly type: "unavailable" }

export const Plugin = define({
  id: "opencode.config.instruction",
  effect: Effect.fn(function* (ctx) {
    const discovery = yield* InstructionDiscovery.Service
    // Activate even when both discovery scopes are disabled: configured `instructions`
    // entries are explicit requests, not discovery.
    yield* Effect.gen(function* () {
      const config = yield* Config.Service
      const fs = yield* FSUtil.Service
      const global = yield* Global.Service
      const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
      const location = yield* Location.Service
      const lock = Semaphore.makeUnsafe(1)
      const start = yield* fs.resolve(location.directory)
      const root = yield* fs.resolve(location.project.directory)
      const home = yield* fs.resolve(global.home)
      const project = discovery.project && FSUtil.contains(root, start)
      const stop = FSUtil.contains(home, start) ? home : root
      const globalFile = yield* fs.resolve(join(global.config, "AGENTS.md"))
      // ~/.claude/CLAUDE.md stands in for the global AGENTS.md when it is missing.
      const claudeGlobalFile = yield* fs.resolve(join(home, ".claude", "CLAUDE.md"))
      const names = InstructionDiscovery.filenames(discovery)
      const globalFiles = discovery.claude ? [globalFile, claudeGlobalFile] : [globalFile]
      const loaded: { current: Loaded } = { current: { type: "available", files: [] } }
      const configured: { sources: string[]; remote: Map<string, InstructionDiscovery.File> } = {
        sources: [],
        remote: new Map(),
      }

      // A missing file may be mid-save and is transient; a denied file (e.g. outside a sandbox grant) stays absent.
      const read = Effect.fn("ConfigInstructionPlugin.read")(function* (filepath: string) {
        return yield* fs.readFileString(filepath).pipe(
          Effect.map((content) => new InstructionDiscovery.File({ path: filepath, content })),
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound" || FSUtil.isAccessDenied(error),
            (error) =>
              Effect.logDebug("instruction file skipped", { path: filepath, reason: error.reason._tag }).pipe(
                Effect.as(error.reason._tag === "NotFound" ? undefined : ("denied" as const)),
              ),
          ),
        )
      })

      const globalSource = Effect.fn("ConfigInstructionPlugin.globalSource")(function* () {
        if (!discovery.global) return []
        for (const candidate of globalFiles) {
          if (!(yield* fs.isFile(candidate))) continue
          const file = yield* read(candidate)
          return file instanceof InstructionDiscovery.File ? [file] : []
        }
        return []
      })

      const projectSource = Effect.fn("ConfigInstructionPlugin.projectSource")(function* () {
        if (!project) return []
        const found = yield* fs.up({ targets: names, start, stop, type: "file" })
        const walked = yield* Effect.forEach(InstructionDiscovery.preferAgents(found), fs.resolve)
        const discovered = new Set(walked.filter((file) => discovery.global || !globalFiles.includes(file)))
        const files = yield* Effect.forEach(discovered, read, { concurrency: "unbounded" })
        if (files.some((file) => file === undefined)) return Instructions.unavailable
        return files.filter((file) => file instanceof InstructionDiscovery.File)
      })

      // Relative patterns search upward from the location to the project root. Without
      // project discovery they resolve against the global config directory instead.
      const match = Effect.fn("ConfigInstructionPlugin.match")(function* (source: string) {
        const expanded = source.startsWith("~/") ? path.join(global.home, source.slice(2)) : source
        const options = { absolute: true, include: "file", dot: true } as const
        if (path.isAbsolute(expanded)) {
          // Keep literal directories working as before. When no literal parent exists, treat
          // the whole source as a glob (`~/notes/**/*.md`) with `/` separators.
          const directory = path.dirname(expanded)
          const hasLiteralParent = yield* fs.isDir(directory)
          return yield* fs
            .scan(hasLiteralParent ? path.basename(expanded) : expanded.replaceAll(path.sep, "/"), {
              ...options,
              ...(hasLiteralParent ? { cwd: directory } : {}),
            })
            .pipe(Effect.orElseSucceed(() => [] as string[]))
        }
        if (project) return yield* fs.globUp(expanded, start, root)
        if (!discovery.global) return []
        return yield* fs
          .scan(expanded, { ...options, cwd: global.config })
          .pipe(Effect.orElseSucceed(() => [] as string[]))
      })

      const configuredSource = Effect.fn("ConfigInstructionPlugin.configuredSource")(function* () {
        const files: InstructionDiscovery.File[] = []
        for (const source of configured.sources) {
          if (isUrl(source)) {
            const file = configured.remote.get(source)
            if (file) files.push(file)
            continue
          }
          for (const item of new Set((yield* match(source)).toSorted())) {
            const resolved = yield* fs.resolve(item)
            const file = yield* read(resolved)
            if (file instanceof InstructionDiscovery.File) files.push(file)
          }
        }
        return files
      })

      // Remote instructions are fetched only when config loads, not on every file rescan.
      // A failed fetch keeps the last good copy or skips the URL, so an unreachable URL
      // never makes the whole instruction set unavailable.
      const reconfigure = Effect.fn("ConfigInstructionPlugin.reconfigure")(
        function* () {
          const entries = yield* config.entries()
          const sources = Array.from(
            new Set(entries.flatMap((entry) => (entry.type === "document" ? (entry.info.instructions ?? []) : []))),
          )
          const fetched = yield* Effect.forEach(
            sources.filter(isUrl),
            (url) =>
              HttpClientRequest.get(url).pipe(
                http.execute,
                Effect.flatMap((response) => response.text),
                Effect.timeout("5 seconds"),
                Effect.map((content) => new InstructionDiscovery.File({ path: url, content })),
                Effect.catchCause((cause) =>
                  Effect.logWarning("failed to fetch instruction url", { url, cause }).pipe(
                    Effect.as(configured.remote.get(url)),
                  ),
                ),
              ),
            { concurrency: 4 },
          )
          configured.sources = sources
          configured.remote = new Map(
            fetched.filter((file) => file !== undefined).map((file) => [file.path, file] as const),
          )
        },
        (effect) => lock.withPermit(effect),
      )

      const isolate = <A, E, R>(source: string, effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to load instruction source", { source, cause }).pipe(
              Effect.as(Instructions.unavailable),
            ),
          ),
        )

      const refresh = Effect.fn("ConfigInstructionPlugin.refresh")(
        function* () {
          const sources = yield* Effect.all({
            global: isolate("global", globalSource()),
            project: isolate("project", projectSource()),
            configured: isolate("configured", configuredSource()),
          })
          loaded.current =
            Array.isArray(sources.global) && Array.isArray(sources.project) && Array.isArray(sources.configured)
              ? { type: "available", files: [...sources.global, ...sources.project, ...sources.configured] }
              : { type: "unavailable" }
        },
        (effect) => lock.withPermit(effect),
      )

      // Subscribe before the first config read so an update in between still triggers a reload.
      yield* ctx.event.subscribe({ types: ["config.updated"] }).pipe(
        Stream.runForEach(() => reconfigure().pipe(Effect.andThen(refresh()), Effect.andThen(discovery.reload()))),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* reconfigure()
      yield* refresh()
      yield* discovery.transform((editor) => {
        if (loaded.current.type === "unavailable") {
          editor.unavailable()
          return
        }
        for (const file of loaded.current.files) editor.add(file)
      })
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to activate instruction source", { cause }).pipe(
          Effect.andThen(discovery.transform((editor) => editor.unavailable())),
          Effect.asVoid,
        ),
      ),
    )
  }),
})

function isUrl(source: string) {
  return URL.canParse(source) && /^https?:$/.test(new URL(source).protocol)
}
