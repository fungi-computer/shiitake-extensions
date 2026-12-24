/** Where a skill folder came from: the work, the person, an installed extension, or the platform. */
export type SkillOrigin =
  | Readonly<{
      /** Project-local or personal skill discovery root. */
      kind: "project" | "personal";
    }>
  | Readonly<{
      /** Skill supplied by an installed extension. */
      kind: "extension";
      /** Identity of the extension supplying the skill. */
      extensionId: string;
    }>
  | Readonly<{
      /** Skill bundled with the host's own build, not found on any disk. */
      kind: "platform";
    }>;

/** Host-owned discovery metadata; bodies are loaded only through skill.load. */
export type SkillDescription = Readonly<{
  /** Name used to load this skill. */
  name: string;
  /** Discovery summary shown before loading the body. */
  description: string;
  /** Absolute file the host reads; the human's /skills view shows it. */
  location: string;
  /** Discovery root or installed extension supplying the skill. */
  origin: SkillOrigin;
  /**
   * The same file as the model should see it: relative to the invocation root,
   * `~/…` under home, otherwise absolute. Display only; loading keys on name.
   */
  displayLocation: string;
}>;

/** Safe discovery explanation, with the original cause kept separately for redacted logs. */
export type SkillDiagnostic = Readonly<{
  /** Discovery location associated with this diagnostic. */
  path: string;
  /** Typed discovery outcome. */
  reason:
    | "invalid"
    | "collision"
    | "unavailable"
    | "bound"
    | "warning"
    | "skipped"
    | "empty";
  /** Safe explanation suitable for discovery output. */
  message: string;
  /** Original cause reserved for the host's redacted logs. */
  cause: unknown;
}>;

/** Discovered skill descriptions and diagnostics from the same scan. */
export type SkillCatalog = Readonly<{
  /** Loadable skills admitted by discovery. */
  skills: readonly SkillDescription[];
  /** Discovery problems and informational outcomes. */
  diagnostics: readonly SkillDiagnostic[];
}>;

/** Host-authenticated person command, or the accepted work asking for a skill. Never model input. */
export type SkillRequester =
  | Readonly<{
      /** A direct person command, authenticated by the host. */
      kind: "person";
    }>
  | Readonly<{
      /** A model turn or Agent command. */
      kind: "work";
      /** Accepted durable work id; null when no work identity is available. */
      commandId: string | null;
    }>;

/** The run asking for discovery: a host may show different Sessions different skills. */
export type SkillCatalogRequest = Readonly<{
  /** Session whose run is asking. */
  sessionId: string;
  /** Missing context is unknown work, never a person. */
  requester?: SkillRequester;
  /** Cancels the scan. */
  signal: AbortSignal;
}>;

/** One skill file requested by a run. */
export type SkillReadRequest = Readonly<{
  /** Session whose run is asking. */
  sessionId: string;
  /** Missing context is unknown work, never a person. */
  requester?: SkillRequester;
  /** Name of the skill to load. */
  name: string;
  /** Contained supporting file; undefined selects SKILL.md. */
  file: string | undefined;
  /** Cancels the read. */
  signal: AbortSignal;
}>;

/** Read-only host port. The host owns frontmatter, discovery and containment. */
export type SkillSource = Readonly<{
  /** Discover available skills without loading their bodies. */
  catalog: (request: SkillCatalogRequest) => Promise<SkillCatalog>;
  /** Load the selected skill body or one contained supporting file. */
  read: (request: SkillReadRequest) => Promise<
    Readonly<{
      /** Name of the loaded skill. */
      name: string;
      /** Selected file within the skill. */
      file: string;
      /** UTF-8 body of the selected file. */
      content: string;
      /** Host-resolved directory containing the skill. */
      baseDirectory: string;
      /** Supporting files available to subsequent contained reads. */
      supportingFiles: readonly string[];
    }>
  >;
}>;
