import fs from "node:fs";
import path from "node:path";

import {
  MODEL_ALIASES,
  PREFERRED_PROVIDER,
  normalizeModel,
  normalizeProvider,
  normalizeReasoningEffort,
  resolveDshHome
} from "../dsh.mjs";
import { loadState } from "../state.mjs";

const BUILTIN_ROUTES = [
  {
    provider: PREFERRED_PROVIDER,
    model: "deepseek-official",
    value: `${PREFERRED_PROVIDER}:deepseek-official`,
    label: "DeepSeek Official (default)",
    efforts: ["off", "low", "high", "max"]
  },
  {
    provider: PREFERRED_PROVIDER,
    model: "deepseek-v4-pro",
    value: `${PREFERRED_PROVIDER}:deepseek-v4-pro`,
    label: "DeepSeek V4 Pro (alias: pro)",
    efforts: ["off", "low", "high", "max"]
  },
  {
    provider: PREFERRED_PROVIDER,
    model: "deepseek-v4-flash",
    value: `${PREFERRED_PROVIDER}:deepseek-v4-flash`,
    label: "DeepSeek V4 Flash (alias: flash)",
    efforts: ["off", "low", "high", "max"]
  }
];

function parseDshSettingsDefaults(env = process.env) {
  const dshHome = resolveDshHome(env);
  const candidates = [
    path.join(dshHome, "settings.yaml"),
    path.join(dshHome, "settings.yml"),
    path.join(dshHome, "config.json")
  ];

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    try {
      const raw = fs.readFileSync(candidate, "utf8");
      if (candidate.endsWith(".json")) {
        const parsed = JSON.parse(raw);
        const provider = parsed.provider || parsed.defaultProvider || null;
        const model = parsed.model || parsed.defaultModel || null;
        const reasoningEffort = parsed.reasoningEffort || parsed.effort || null;
        if (provider || model) {
          return { provider, model, reasoningEffort };
        }
        continue;
      }
      const providerMatch = raw.match(/^\s*(?:default_?provider|provider)\s*:\s*["']?([A-Za-z0-9._/-]+)["']?/m);
      const modelMatch = raw.match(/^\s*(?:default_?model|model)\s*:\s*["']?([A-Za-z0-9._/-]+)["']?/m);
      const effortMatch = raw.match(/^\s*(?:reasoning_?effort|effort)\s*:\s*["']?([A-Za-z0-9._-]+)["']?/m);
      if (providerMatch || modelMatch) {
        return {
          provider: providerMatch ? providerMatch[1] : null,
          model: modelMatch ? modelMatch[1] : null,
          reasoningEffort: effortMatch ? effortMatch[1] : null
        };
      }
    } catch {
      // Ignore unreadable settings files.
    }
  }
  return { provider: null, model: null, reasoningEffort: null };
}

export async function resolveEffectiveRoute(options = {}) {
  const env = options.env ?? process.env;
  let stateConfig = null;
  if (options.cwd) {
    try {
      stateConfig = loadState(options.cwd, env).config;
    } catch {
      stateConfig = null;
    }
  }
  const homeDefaults = parseDshSettingsDefaults(env);

  const explicitModel = normalizeModel(options.model, env);
  const explicitProvider = normalizeProvider(options.provider, env);
  const explicitEffort = normalizeReasoningEffort(options.effort, env);

  const provider =
    explicitProvider ||
    stateConfig?.defaultProvider ||
    homeDefaults.provider ||
    PREFERRED_PROVIDER;

  const rawModel =
    explicitModel ||
    stateConfig?.defaultModel ||
    homeDefaults.model ||
    "deepseek-official";

  const model = MODEL_ALIASES.get(String(rawModel).toLowerCase()) || rawModel;
  const reasoningEffort =
    explicitEffort ||
    stateConfig?.defaultEffort ||
    homeDefaults.reasoningEffort ||
    undefined;

  return {
    provider,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {})
  };
}

export async function discoverModelCatalog(options = {}) {
  const env = options.env ?? process.env;
  const effective = await resolveEffectiveRoute({ cwd: options.cwd, env });
  const routes = [...BUILTIN_ROUTES];
  const exists = routes.some((r) => r.provider === effective.provider && r.model === effective.model);
  if (!exists) {
    routes.unshift({
      provider: effective.provider,
      model: effective.model,
      value: `${effective.provider}:${effective.model}`,
      label: `${effective.provider}:${effective.model}`,
      efforts: ["off", "low", "high", "max"]
    });
  }

  return {
    routes,
    current: {
      provider: effective.provider,
      model: effective.model
    },
    efforts: ["off", "low", "high", "max"],
    currentEffort: effective.reasoningEffort ?? null,
    preferredProvider: PREFERRED_PROVIDER,
    source: "sdk-static"
  };
}
