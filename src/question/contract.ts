import {
  AttentionRecipientSchema,
  AttentionEscalationSchema,
} from "@fungi.computer/session-wire/session-attention";
import { ExtensionId } from "@fungi.computer/session-wire/extension-contract";
import * as Schema from "effect/Schema";
import { CatalogStep } from "../internal/catalog.js";

const text = (maximum: number) =>
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maximum),
    Schema.isPattern(/\S/u),
  );
/** The shape rule for a question id; the ask tool's input uses this same one. */
export const questionIdPattern = /^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/u;
/** The bounds on a question set, shared by this contract and the ask tool's input. */
export const questionLimits = Object.freeze({
  /** Longest question id, in characters. */
  idMax: 32,
  /** Longest header above a question, in characters. */
  headerMax: 12,
  /** Longest question text, in characters. */
  questionMax: 1_000,
  /** Longest option label, in characters. */
  labelMax: 60,
  /** Longest option description, in characters. */
  descriptionMax: 300,
  /** Fewest options a question offers. */
  optionsMin: 2,
  /** Most options a question offers. */
  optionsMax: 4,
  /** Fewest questions in one call. */
  questionsMin: 1,
  /** Most questions in one call. */
  questionsMax: 4,
});
/** A proposed App write; the host resolves its binding and decodes its input. */
export const QuestionWrite = Schema.Struct({
  /** App binding visible to this Agent. */
  binding: text(128),
  /** Declared App method to approve. */
  method: text(128),
  /** Proposed JSON input, decoded by the App method schema. */
  input: Schema.Json,
});
/** The host's admission identity, never accepted from the ask tool. */
export const QuestionApproval = Schema.Struct({
  /** Host digest of the admitted exact call and authority. */
  key: text(256),
});
/** One proposed write in the question tool. */
export type QuestionWrite = Schema.Schema.Type<typeof QuestionWrite>;

/** A decision question: first option is recommended, free text belongs to the host. */
export const Question = Schema.Struct({
  /** Identity used to associate this question with its answer. */
  id: text(questionLimits.idMax).check(Schema.isPattern(questionIdPattern)),
  /** Short label shown above the question. */
  header: text(questionLimits.headerMax),
  /** Decision presented to the person. */
  question: text(questionLimits.questionMax),
  /** Offered choices, with the recommended choice first. */
  options: Schema.Array(
    Schema.Struct({
      /** Choice label returned in an answer's selection. */
      label: text(questionLimits.labelMax),
      /** Explanation of the choice's trade-off. */
      description: text(questionLimits.descriptionMax),
      /** Proposed write, admitted before the question is recorded. */
      approves: Schema.optionalKey(QuestionWrite),
      /** Host-authored exact-call identity, absent from model input. */
      approval: Schema.optionalKey(QuestionApproval),
    }),
  ).check(
    Schema.isMinLength(questionLimits.optionsMin),
    Schema.isMaxLength(questionLimits.optionsMax),
    Schema.makeFilter(
      (options) =>
        new Set(options.map((option) => option.label)).size ===
          options.length || "Option labels must be unique",
      {
        representation: {
          id: "botanical/ask/unique-option-labels",
          payload: null,
        },
      },
    ),
  ),
  /** Whether the person may select more than one offered choice. */
  multiple: Schema.optionalKey(Schema.Boolean),
});
/** Bounded question set with distinct question identities. */
export const Questions = Schema.Array(Question).check(
  Schema.isMinLength(questionLimits.questionsMin),
  Schema.isMaxLength(questionLimits.questionsMax),
  Schema.makeFilter(
    (questions) =>
      new Set(questions.map((question) => question.id)).size ===
        questions.length || "Question ids must be unique",
    {
      representation: {
        id: "botanical/ask/unique-question-ids",
        payload: null,
      },
    },
  ),
);
/** One decoded decision question. */
export type Question = Schema.Schema.Type<typeof Question>;
/** The complete question data shared by ordinary Session clients. */
export const OpenAsk = Schema.Struct({
  /** Durable identity of the open ask. */
  askId: Schema.String,
  /**
   * The Agent this ask waits on first, derived by the host from whom the
   * asking run's work came from. Absent means a person. An ask waiting on an
   * Agent is calm: the Agent answers it or escalates it to its own parent.
   */
  waitingOn: Schema.optionalKey(AttentionRecipientSchema),
  /** Latest explicit escalation or evidence that the waiting Agent is gone. */
  escalated: Schema.optionalKey(AttentionEscalationSchema),
  /**
   * The tool call that asked, so a client can tell which call is waiting on
   * this card. Absent when the host did not name the call.
   */
  toolCallId: Schema.optionalKey(Schema.String),
  /** Decisions awaiting the person's answers. */
  questions: Questions,
  /** Whether the ask is live in a turn or parked for later. */
  status: Schema.Literals(["live", "parked"]),
  /** Creation timestamp. */
  createdAt: Schema.Number,
  /** Expiry timestamp, or null when none is set. */
  expiresAt: Schema.NullOr(Schema.Number),
});
/** One live or parked ask visible to Session clients. */
export type OpenAsk = Schema.Schema.Type<typeof OpenAsk>;
/** Stable identity for a human command and its retry. */
export const RequestId = text(256);
/** Answers keyed by question id, with selected choices and optional free text. */
export const Answers = Schema.Record(
  Question.fields.id,
  Schema.Struct({
    /** Labels of the offered choices selected by the person. */
    selected: Schema.Array(text(60)).check(Schema.isMaxLength(4)),
    /** Optional free-text answer supplied by the person. */
    text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
  }),
);
/** Decoded answers indexed by question identity. */
export type Answers = Schema.Schema.Type<typeof Answers>;
/** Idempotent human submission of a complete answer set. */
export const AnswerInput = Schema.Struct({
  /** Ask being answered. */
  askId: text(256),
  /** Stable identity shared by this command and its retries. */
  requestId: RequestId,
  /** Answers to the ask's question set. */
  answers: Answers,
});
/** Decoded human answer submission. */
export type AnswerInput = Schema.Schema.Type<typeof AnswerInput>;
/** Idempotent human refusal to answer an ask. */
export const DeclineInput = Schema.Struct({
  /** Ask being declined. */
  askId: text(256),
  /** Stable identity shared by this command and its retries. */
  requestId: RequestId,
  /** Optional explanation for declining. */
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
});
/** Decoded human decline submission. */
export type DeclineInput = Schema.Schema.Type<typeof DeclineInput>;
/** Terminal question outcomes, shared by human replies and model withdrawal. */
export const ClosedStatus = Schema.Literals([
  "answered",
  "declined",
  "withdrawn",
  "expired",
  "cancelled",
  "undeliverable",
]);
/** Admission, already-closed state, or absence returned to a human reply. */
export const HumanResult = Schema.Union([
  Schema.Struct({
    /** Reply was accepted. */
    result: Schema.Literal("accepted"),
    /** Whether the reply resumed its turn or became a follow-up. */
    via: Schema.Literals(["in_turn", "follow_up"]),
    /** The follow-up command carrying the reply, when it became one. */
    commandId: Schema.optionalKey(text(256)),
  }),
  Schema.Struct({
    /** Ask had already reached a terminal state. */
    result: Schema.Literal("closed"),
    /** Terminal state that prevented another answer. */
    status: ClosedStatus,
  }),
  Schema.Struct({
    /** No ask with this identity exists. */
    result: Schema.Literal("not_found"),
  }),
]);
/** Decoded outcome of a human answer or decline. */
export type HumanResult = Schema.Schema.Type<typeof HumanResult>;

/** Only the Agent an Ask waits on may answer or escalate it. */
export const SenderRefusal = Schema.Struct({
  /** The caller is not the Agent this Ask waits on. */
  result: Schema.Literal("refused"),
  /** Explains why the Agent's response cannot be applied. */
  reason: Schema.Literal("not_sender"),
});
/** Outcome of the Agent an Ask waits on answering it. */
export const AgentAnswerResult = Schema.Union([HumanResult, SenderRefusal]);
/** Decoded result of an authenticated Agent answer. */
export type AgentAnswerResult = Schema.Schema.Type<typeof AgentAnswerResult>;

/** The Agent that answered, as the host authenticated it. */
export const AnsweredBy = Schema.Struct({
  /** Identifies an Agent, never a person. */
  kind: Schema.Literal("agent"),
  /** Stable identity of the authenticated Agent. */
  agentId: text(256),
});

/** What a closed ask resolved to, kept for the person's timeline. */
export const ClosedOutcome = Schema.Struct({
  /** Identity of the ask; the follow-up message's origin correlation names it. */
  askId: Schema.String,
  /**
   * The tool call whose result carried this answer back to the Agent, so a
   * client can show the answer where the call stands. Absent when the answer
   * reached the Agent as a follow-up message instead.
   */
  toolCallId: Schema.optionalKey(Schema.String),
  /** How the ask ended. */
  status: Schema.Literals(["answered", "declined", "expired"]),
  /** The answers, as given or as the expiry default applied them. */
  answers: Schema.optionalKey(Answers),
  /** Set when an Agent, not a person, gave the answers. */
  answeredBy: Schema.optionalKey(AnsweredBy),
  /** Expiry only: stop, or carry on with the recommended answers. */
  action: Schema.optionalKey(
    Schema.Literals(["stop", "proceed_with_recommended"]),
  ),
});
/** One decoded closed outcome. */
export type ClosedOutcome = Schema.Schema.Type<typeof ClosedOutcome>;
/** The most recent outcomes kept per Session. */
export const recentOutcomeLimit = 8;
/** Bounded set of open asks, and recent outcomes, projected into the Session. */
export const AskProjection = Schema.Struct({
  /** Currently visible live and parked asks. */
  asks: Schema.Array(OpenAsk).check(Schema.isMaxLength(4)),
  /**
   * Recent outcomes, newest first, for clients that show what was answered.
   * A Session's owner and its clients ship separately, so a client treats an
   * absent list as none.
   */
  closed: Schema.optionalKey(
    Schema.Array(ClosedOutcome).check(Schema.isMaxLength(recentOutcomeLimit)),
  ),
});

/** Outcome of the Agent an Ask waits on passing it on. */
export const EscalateResult = Schema.Union([
  Schema.Struct({
    /** The Ask was passed one authenticated parent hop upward. */
    result: Schema.Literal("escalated"),
    /** The next recipient is an Agent, not yet a person. */
    to: Schema.Literal("agent"),
    /** Exact Agent and Session that now own the decision. */
    waitingOn: AttentionRecipientSchema,
  }),
  Schema.Struct({
    /** The Ask now waits on someone else. */
    result: Schema.Literal("escalated"),
    /** Whom it waits on now: a person. */
    to: Schema.Literal("person"),
  }),
  Schema.Struct({
    /** Ask had already reached a terminal state. */
    result: Schema.Literal("closed"),
    /** Terminal state that prevented the escalation. */
    status: ClosedStatus,
  }),
  Schema.Struct({
    /** No ask with this identity exists. */
    result: Schema.Literal("not_found"),
  }),
  SenderRefusal,
]);
/** Decoded result of passing an Ask on. */
export type EscalateResult = Schema.Schema.Type<typeof EscalateResult>;

/** The Agent's request to pass an Ask on; the caller is host context. */
export const EscalateInput = Schema.Struct({
  /** Ask being passed on. */
  askId: text(256),
  /** Explanation retained with the handoff. */
  note: Schema.optional(Schema.String.check(Schema.isMaxLength(1000))),
});

const answerStep = {
  /** Ask whose answer draft is being edited. */
  askId: AnswerInput.fields.askId,
  /** Identity of the eventual answer command. */
  requestId: RequestId,
  /** Zero-based question being edited. */
  index: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: 3 }),
  ),
  /** Answers accumulated by preceding conversation steps. */
  answers: Answers,
};
/** The answer conversation carries its draft between decision steps. */
export const AnswerFlowInput = Schema.Union([
  Schema.Struct({
    /** One decision answered in the composer. */
    stage: Schema.Literal("decision"),
    ...answerStep,
    /** The person's picks and optional written answer for question `index`. */
    answer: Answers.value,
  }),
  Schema.Struct({
    /** Ask whose answer conversation should be opened. */
    askId: AnswerInput.fields.askId,
    /** The tool call that asked, carried so the client can tie card to call. */
    toolCallId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({}),
]);

/** One parked approval's id; the Hub's own record id. */
const ApprovalWaitId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
);
/** A parked approval the Session waits on: its id and what it asks, in a line. */
export const ApprovalWaitInput = Schema.Struct({
  /** The Hub's own record id for the approval. */
  approvalId: ApprovalWaitId,
  /** One plain line saying what the person is asked to approve. */
  summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  /** When the approval expires: the hold never outlives it by more than a margin. */
  expiresAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
/**
 * The caller identity only the Hub host supplies when it holds or releases a
 * parked approval. Commands decode no caller from HTTP, so a human client
 * reaching these commands has none and is refused.
 */
export const hubApprovalCaller = "hub:approvals";
/** The approval that ended, so the Session stops waiting on it. */
export const ApprovalReleaseInput = Schema.Struct({
  /** The Hub's own record id for the approval. */
  approvalId: ApprovalWaitId,
});

/** Human reads and the ordinary projection slot; model operations belong to the host. */
export const questionContract = {
  /** Stable extension identity. */
  id: ExtensionId.make("botanical-session-question"),
  /** Human question controls admitted by the Session owner. */
  commands: {
    /** Advance the server-owned answer conversation. */
    answerFlow: {
      /** The Session owns its asks and replies. */
      scope: "session",
      /** Decode the current answer-draft step. */
      input: AnswerFlowInput,
      /** Return the next human conversation step. */
      output: CatalogStep,
    },
    /** Hub-only member answer; member identity comes from authenticated ingress. */
    memberRespond: {
      /** The Session owns the question and its consent. */
      scope: "session",
      /** Authenticate the member separately from the decoded answer command. */
      input: Schema.Union([
        Schema.Struct({
          /** Member established by trusted Hub ingress. */
          memberId: text(256),
          /** Advance the question's answer conversation. */
          command: Schema.Literal("answerFlow"),
          /** Current answer conversation step. */
          input: AnswerFlowInput,
        }),
        Schema.Struct({
          /** Member established by trusted Hub ingress. */
          memberId: text(256),
          /** Submit the completed answer directly. */
          command: Schema.Literal("answer"),
          /** Selected options for the question. */
          input: AnswerInput,
        }),
        Schema.Struct({
          /** Member established by trusted Hub ingress. */
          memberId: text(256),
          /** Decline without granting consent. */
          command: Schema.Literal("decline"),
          /** Question to decline and optional reason. */
          input: DeclineInput,
        }),
      ]),
      /** Next conversation step or terminal answer result. */
      output: Schema.Union([CatalogStep, HumanResult]),
    },
    /** Hub-only atomic consumption of one member's exact-call consent. */
    consumeApproval: {
      /** Consent cannot cross Session boundaries. */
      scope: "session",
      /** Exact admitted call whose consent is requested. */
      input: Schema.Struct({
        /** Host digest of the call and its live authority. */
        key: text(256),
      }),
      /** Atomic single-use result, including the verified approving member. */
      output: Schema.Union([
        Schema.Struct({
          /** No recorded member consent matches this call. */
          kind: Schema.Literal("absent"),
        }),
        Schema.Struct({
          /** Recorded consent cannot be used. */
          kind: Schema.Literal("refused"),
          /** Actual expiry or prior-consumption reason. */
          cause: Schema.String,
        }),
        Schema.Struct({
          /** Consent was consumed by this invocation. */
          kind: Schema.Literal("approved"),
          /** Member whose current access must authorize the write. */
          memberId: text(256),
        }),
      ]),
    },
    /** Submit a person's completed answers. */
    answer: {
      /** The Session owns this ask. */
      scope: "session",
      /** Decode the answer submission. */
      input: AnswerInput,
      /** Return admission or the ask's terminal state. */
      output: HumanResult,
    },
    /** Submit the answer of the Agent this Ask waits on; never a human answer. */
    answerAgent: {
      /** The child Session owns the Ask; caller authority is host context. */
      scope: "session",
      /** Decode the answer submission without any caller-supplied actor. */
      input: AnswerInput,
      /** Attribute the accepted answer to its authenticated Agent. */
      output: Schema.Struct({
        /** Whether the answer was accepted, or why not. */
        result: AgentAnswerResult,
        /** The authenticated Agent that answered. */
        answeredBy: AnsweredBy,
      }),
    },
    /** Pass the Ask on from the Agent it waits on; never a human action. */
    escalateAgent: {
      /** The child Session owns the Ask; caller authority is host context. */
      scope: "session",
      /** Decode the escalation without any caller-supplied recipient. */
      input: EscalateInput,
      /** Where the Ask waits now, or why it did not move. */
      output: EscalateResult,
    },
    /** Decline an ask with an optional note. */
    decline: {
      /** The Session owns this ask. */
      scope: "session",
      /** Decode the decline submission. */
      input: DeclineInput,
      /** Return admission or the ask's terminal state. */
      output: HumanResult,
    },
    /** Host only: the Hub parked an App approval for this Session; it waits for a person like a question. */
    holdApproval: {
      /** The Session owns the wait. */
      scope: "session",
      /** The approval's own id and a short line saying what it is. */
      input: ApprovalWaitInput,
      /** Nothing to return. */
      output: Schema.Struct({}),
    },
    /** Host only: that approval ended (answered, denied, expired or withdrawn); the Session no longer waits on it. */
    releaseApproval: {
      /** The Session owns the wait. */
      scope: "session",
      /** The approval's own id. */
      input: ApprovalReleaseInput,
      /** Nothing to return. */
      output: Schema.Struct({}),
    },
    /** Read the Session's open asks. */
    list: {
      /** The Session owns the ask collection. */
      scope: "session",
      /** No additional arguments are required. */
      input: Schema.Struct({}),
      /** Decode the currently visible asks. */
      output: AskProjection,
    },
  },
  /** Open asks visible to Session clients. */
  projection: {
    /** Decoder for projected asks. */
    schema: AskProjection,
  },
} as const;
