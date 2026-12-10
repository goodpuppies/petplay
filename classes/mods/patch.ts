/**
 * Harmony-style hooks on PetPlay's functions, for mod code running in a worker
 * (`Mod.loadInto`): `before` can change the arguments or skip the call with a result of its own,
 * `after` can change the result, `replace` stands in for the body.
 *
 * ```ts
 * // loaded into webxr with mod.loadInto("webxr", …)
 * import { patch } from "@petplay/classes/mods/patch.ts";
 * export default () =>
 *   patch(import.meta.resolve("@petplay/classes/environment/toastStore.ts"), "pushToast", {
 *     before: (call) => { call.args[0] = { ...call.args[0], title: `[mod] ${call.args[0].title}` }; },
 *   });
 * ```
 *
 * The first hook on a top-level function instruments its body once, in this isolate, through the
 * inspector (`Debugger.setScriptSource`, as stageforge's `HotPatch` does): a prologue asks the hook
 * table whether to run, takes the (possibly changed) arguments back into the parameters, and every
 * `return x` becomes `return exit(x)` so `after` sees the result. The edit adds no closure and no
 * new reference to a module binding: V8 refuses either when the module has `let`s that other
 * functions write (`BlockedByTopLevelEsModuleChange`), which most of PetPlay's stores do. Hooks are
 * added and removed in the table; a function stays instrumented (a pass-through without hooks),
 * since every `setScriptSource` walks the whole heap (about 2 s on a 200 MB isolate, frozen
 * meanwhile).
 *
 * Targets: a top-level `function name()` (exported or not; `replace` needs it exported, since its
 * `original` is called through the export); or `Class.method` for a method of an exported class,
 * wrapped on the prototype (V8 will not edit a method body in a module). Generators are refused.
 * For an async function `after` sees the value the body returns, not the promise. A later hot
 * patch or peer patch of the same module replaces the source and with it the instrumentation:
 * hooks on it stop running until patched again.
 */
type Call = {
  /** The arguments; `before` may replace entries. */
  args: unknown[];
  self: unknown;
  /** Set by `before` to skip the original (and `replace`); `after` still runs. */
  result?: unknown;
  skip?: boolean;
};

export type Hooks = {
  before?: (call: Call) => void;
  replace?: (call: Call, original: (...args: unknown[]) => unknown) => unknown;
  after?: (call: Call & { result: unknown }) => void;
};

type Original = (this: unknown, ...args: unknown[]) => unknown;

/** One call through instrumented code: the prologue reads `skip` and `call.args`, returns go through `exit`. */
type Frame = {
  call: Call;
  skip: boolean;
  /** Whether `before` changed the arguments (only then are they assigned back to the parameters). */
  changed: boolean;
  exit(value: unknown): unknown;
};

type Table = {
  version: 2;
  hooks: Map<string, Hooks[]>;
  instrumented: Set<string>;
  /** The original of an instrumented function, for `replace`. */
  originals: Map<string, Original>;
  /** Keys whose next call is `replace` calling the original: no hooks. */
  passing: Set<string>;
  enter(key: string, self: unknown, args: ArrayLike<unknown>): Frame;
  run(key: string, self: unknown, args: ArrayLike<unknown>, original: Original): unknown;
};

const HOOKS_GLOBAL = "__petplayModHooks";

/** Shared by every copy of this module in the isolate (a hot reload makes a new one). */
const table: Table = (() => {
  const g = globalThis as Record<string, unknown>;
  const existing = g[HOOKS_GLOBAL] as Table | undefined;
  if (existing?.version === 2) return existing;
  const hooks = new Map<string, Hooks[]>();
  const originals = new Map<string, Original>();
  const passing = new Set<string>();

  const finish = (list: Hooks[], call: Call, value: unknown) => {
    call.result = value;
    for (const h of list) h.after?.(call as Call & { result: unknown });
    return call.result;
  };
  const through =
    (key: string, self: unknown, original: Original | undefined) => (...args: unknown[]) => {
      if (original == null) {
        throw new Error(`patch: ${key} is not exported, so replace cannot call its original`);
      }
      passing.add(key);
      try {
        return original.apply(self, args);
      } finally {
        passing.delete(key);
      }
    };
  /** Runs `before` and `replace`; returns whether the original body still has to run. */
  const begin = (list: Hooks[], call: Call, original: (...args: unknown[]) => unknown) => {
    for (const h of list) h.before?.(call);
    if (call.skip) return false;
    const replacing = list.findLast((h) => h.replace != null);
    if (replacing == null) return true;
    call.result = replacing.replace!(call, original);
    return false;
  };

  const created: Table = {
    version: 2,
    hooks,
    instrumented: new Set(),
    originals,
    passing,
    enter(key, self, args) {
      const call: Call = { args: Array.from(args), self };
      const list = hooks.get(key);
      if (passing.delete(key) || list == null || list.length === 0) {
        return { call, skip: false, changed: false, exit: (value) => value };
      }
      const runs = begin(list, call, through(key, self, originals.get(key)));
      const changed = call.args.length !== args.length ||
        call.args.some((value, i) => value !== args[i]);
      return {
        call,
        skip: !runs,
        changed,
        exit: (value) => finish(list, call, runs ? value : call.result),
      };
    },
    run(key, self, args, original) {
      const call: Call = { args: Array.from(args), self };
      const list = hooks.get(key) ?? [];
      const runs = begin(list, call, (...a) => original.apply(self, a));
      return finish(list, call, runs ? original.apply(self, call.args) : call.result);
    },
  };
  g[HOOKS_GLOBAL] = created;
  return created;
})();

/** Hooks `target` ("name" or "Class.method") in `moduleUrl`. Returns the removal. */
export async function patch(moduleUrl: string, target: string, hook: Hooks): Promise<() => void> {
  const key = `${moduleUrl}#${target}`;
  if (!table.instrumented.has(key)) {
    if (target.includes(".")) await wrapMethod(moduleUrl, target, key);
    else await instrument(moduleUrl, target, key);
    table.instrumented.add(key);
  }
  const list = table.hooks.get(key) ?? [];
  list.push(hook);
  table.hooks.set(key, list);
  return () => {
    const current = table.hooks.get(key) ?? [];
    const at = current.indexOf(hook);
    if (at >= 0) current.splice(at, 1);
  };
}

type Node = { type: string; start: number; end: number; [field: string]: unknown };

/**
 * A method is wrapped on its class's prototype, not in source: V8 refuses to edit a method body
 * in a module (`BlockedByTopLevelEsModuleChange`; a class body is top-level code). So the class
 * must be exported. The module is already loaded here, so importing it returns the same instance.
 */
async function wrapMethod(moduleUrl: string, target: string, key: string): Promise<void> {
  const [className, method] = target.split(".", 2);
  const module = await import(moduleUrl) as Record<string, unknown>;
  const cls = module[className];
  const proto = typeof cls === "function"
    ? (cls as { prototype?: Record<string, unknown> }).prototype
    : undefined;
  if (proto == null) {
    throw new Error(`patch: ${moduleUrl} does not export a class ${className}`);
  }
  const original = proto[method];
  if (typeof original !== "function") {
    throw new Error(`patch: ${className} has no method ${method}`);
  }
  proto[method] = function (this: unknown) {
    return table.run(key, this, arguments, original as Original);
  };
}

async function instrument(moduleUrl: string, target: string, key: string): Promise<void> {
  const { Session } = await import("node:inspector");
  const session = new Session();
  const scripts = new Map<string, string>();
  session.on("Debugger.scriptParsed", (message: { params: { url: string; scriptId: string } }) => {
    scripts.set(message.params.url, message.params.scriptId);
  });
  session.connect();
  // deno-lint-ignore no-explicit-any
  const post = (method: string, params: Record<string, unknown> = {}): Promise<any> =>
    new Promise((resolve, reject) =>
      session.post(
        method,
        params,
        (error: Error | null, result: unknown) => error ? reject(error) : resolve(result),
      )
    );
  try {
    await post("Debugger.enable");
    const scriptId = scripts.get(moduleUrl);
    if (scriptId == null) throw new Error(`patch: ${moduleUrl} is not loaded in this worker`);
    const { scriptSource } = await post("Debugger.getScriptSource", { scriptId }) as {
      scriptSource: string;
    };
    // V8 maps old to new source with a textual diff, which now and then lines the inserted code
    // up with a neighbouring brace and calls it a top-level change; other padding avoids that.
    let status = "";
    for (let padding = 0; padding < 4; padding++) {
      const result = await post("Debugger.setScriptSource", {
        scriptId,
        scriptSource: rewrite(scriptSource, target, key, " ".repeat(padding)),
      }) as { status?: string; exceptionDetails?: { text?: string } };
      if (result.exceptionDetails) {
        status = result.exceptionDetails.text ?? "exception";
        break;
      }
      status = result.status ?? "Ok";
      if (status !== "BlockedByTopLevelEsModuleChange") break;
    }
    if (status !== "Ok") throw new Error(`patch: V8 refused ${target} in ${moduleUrl}: ${status}`);
  } finally {
    await post("Debugger.disable").catch(() => {});
    session.disconnect();
  }
  const exported = (await import(moduleUrl) as Record<string, unknown>)[target];
  if (typeof exported === "function") table.originals.set(key, exported as Original);
}

const { parse } = await import("acorn");

const FRAME = "__petplayHook";

/**
 * The module's source with `target`'s body instrumented in place. Nothing is wrapped in a new
 * function (see the module doc): a prologue and a rewrite of the body's own `return`s.
 */
function rewrite(source: string, target: string, key: string, padding = ""): string {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" }) as unknown as Node;
  const fn = findTarget(ast, target);
  if (fn == null) throw new Error(`patch: no top-level ${target} in the module`);
  if (fn.generator) throw new Error(`patch: ${target} is a generator, which cannot be hooked`);
  const body = fn.body as Node;
  const params = fn.params as Node[];
  const edits: { at: number; end: number; text: string }[] = [];
  for (const ret of ownReturns(body)) {
    const argument = ret.argument as Node | null;
    edits.push(
      argument == null
        ? { at: ret.start, end: ret.end, text: `return ${FRAME}.exit(undefined);` }
        : { at: argument.start, end: argument.start, text: `${FRAME}.exit((` },
    );
    if (argument != null) edits.push({ at: argument.end, end: argument.end, text: "))" });
  }
  const assignParams = params.length === 0
    ? ""
    : ` ${FRAME}.changed && (${params.map((p, i) => assignParam(source, p, i)).join(", ")});`;
  edits.push({
    at: body.start + 1,
    end: body.start + 1,
    text: ` const ${FRAME} = globalThis.${HOOKS_GLOBAL}.enter(${
      JSON.stringify(key)
    }, this, arguments); if (${FRAME}.skip) return ${FRAME}.exit(undefined);${assignParams}${padding}`,
  });
  edits.push({ at: body.end - 1, end: body.end - 1, text: ` return ${FRAME}.exit(undefined); ` });
  edits.sort((a, b) => b.at - a.at || b.end - a.end);
  let out = source;
  for (const edit of edits) out = out.slice(0, edit.at) + edit.text + out.slice(edit.end);
  return out;
}

/**
 * Assigns argument `i` back to a parameter. A default is not evaluated a second time: a defaulted
 * parameter keeps its value unless the hook gave one.
 */
function assignParam(source: string, param: Node, i: number): string {
  const args = `${FRAME}.call.args`;
  if (param.type === "RestElement") {
    return `(${source.slice((param.argument as Node).start, param.end)} = ${args}.slice(${i}))`;
  }
  if (param.type === "AssignmentPattern") {
    const left = param.left as Node;
    return `(${args}[${i}] !== undefined && (${
      source.slice(left.start, left.end)
    } = ${args}[${i}]))`;
  }
  return `(${source.slice(param.start, param.end)} = ${args}[${i}])`;
}

const NESTED_SCOPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
]);

/** The `return` statements of `body` itself, not of functions nested in it. */
function ownReturns(body: Node): Node[] {
  const found: Node[] = [];
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (node == null || typeof node !== "object" || typeof (node as Node).type !== "string") return;
    const n = node as Node;
    if (NESTED_SCOPES.has(n.type)) return;
    if (n.type === "ReturnStatement") found.push(n);
    for (const [field, value] of Object.entries(n)) {
      if (field !== "type" && field !== "start" && field !== "end") visit(value);
    }
  };
  visit(body.body);
  return found;
}

function findTarget(program: Node, target: string): Node | null {
  for (let statement of program.body as Node[]) {
    if (
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
    ) {
      if (statement.declaration == null) continue;
      statement = statement.declaration as Node;
    }
    const name = (statement.id as { name?: string } | null)?.name;
    if (statement.type === "FunctionDeclaration" && name === target) return statement;
  }
  return null;
}
