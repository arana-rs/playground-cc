// Pure, structured data types returned by the engine debugger subsystem.
// Never contains localized UI strings (design/debugger.md#where-it-lives).
import type { Diagnostic, Range } from '../diagnostic';
import type { LeakReport } from '../memory';
import type { RunEnd } from '../run';

export type PrintFormat = 'x' | 'd' | 'u' | 'o' | 't' | 'c' | 'a' | 'f' | 's';

export type ExamineUnit = 'b' | 'h' | 'w' | 'g';

export interface ExamineSpec {
  readonly count: number;
  readonly format: PrintFormat;
  readonly unit: ExamineUnit;
}

export type DebugErrorCode =
  | 'unknown_command'
  | 'ambiguous_command'
  | 'invalid_argument'
  | 'missing_argument'
  | 'no_program'
  | 'not_running'
  | 'already_running'
  | 'program_faulted'
  | 'cannot_finish_main'
  | 'no_frame'
  | 'no_breakpoint'
  | 'no_display'
  | 'no_history'
  | 'history_truncated'
  | 'no_source_line'
  | 'unknown_function'
  | 'ambiguous_function'
  | 'unknown_symbol'
  | 'not_in_scope'
  | 'not_lvalue'
  | 'not_scalar_watch'
  | 'not_pointer'
  | 'const_write'
  | 'string_literal_write'
  | 'call_unsupported'
  | 'assignment_unsupported'
  | 'unwritten_value'
  | 'memory_invalid_pointer'
  | 'memory_null_dereference'
  | 'memory_use_after_free'
  | 'memory_dangling_pointer'
  | 'memory_out_of_bounds'
  | 'type_error'
  | 'syntax_error'
  | 'nesting_limit'
  | 'no_previous_command'
  | 'unknown_info'
  | 'invalid_format'
  | 'invalid_count'
  | 'invalid_frame'
  | 'division_by_zero'
  | 'overflow'
  | 'shift_invalid'
  | 'float_to_int'
  | 'no_line_info'
  | 'end_of_block'
  | 'no_debug_info';

export interface DebugError {
  readonly code: DebugErrorCode;
  readonly args: Readonly<Record<string, string | number>>;
  /** Present when the error comes directly from an engine diagnostic (syntax/type/memory UB). */
  readonly diagnostic?: Diagnostic;
}

export interface DebugArrayItem {
  readonly value: DebugValue;
  /** Set when a run of at least 10 consecutive equal elements is collapsed (`<repeats N times>`). */
  readonly repeat?: number;
}

export interface DebugRecordField {
  readonly name: string;
  readonly value: DebugValue;
}

export type DebugValue =
  | { readonly kind: 'int'; readonly text: string; readonly charText?: string }
  | { readonly kind: 'enum'; readonly name?: string; readonly value: string }
  | { readonly kind: 'float'; readonly text: string }
  | {
      readonly kind: 'pointer';
      readonly type: string;
      readonly address: string;
      readonly null?: boolean;
      readonly invalid?: boolean;
      readonly fn?: string;
      readonly string?: string;
      readonly stringTruncated?: boolean;
    }
  | { readonly kind: 'string'; readonly text: string; readonly truncated?: boolean }
  | { readonly kind: 'unwritten' }
  | {
      readonly kind: 'array';
      readonly elements: readonly DebugArrayItem[];
      readonly truncated?: boolean;
    }
  | {
      readonly kind: 'record';
      readonly fields: readonly DebugRecordField[];
      readonly truncated?: boolean;
    }
  | { readonly kind: 'truncated' }
  | { readonly kind: 'void' };

export interface NamedValue {
  readonly name: string;
  readonly value: DebugValue;
  readonly truncated?: boolean;
}

export interface BacktraceFrame {
  /** GDB frame index: 0 is the innermost frame, higher numbers are callers. */
  readonly index: number;
  readonly function: string;
  readonly range?: Range;
}

export interface BreakpointInfo {
  readonly id: number;
  readonly kind: 'breakpoint' | 'watchpoint';
  readonly enabled: boolean;
  readonly range?: Range;
  readonly function?: string;
  readonly expr?: string;
}

export interface ExamineLine {
  readonly address: string;
  readonly values: readonly DebugValue[];
}

export interface PtypeMember {
  readonly name: string;
  readonly type: string;
}

export interface PtypeEnumerator {
  readonly name: string;
  readonly value: string;
}

export type PtypeBody =
  | {
      readonly kind: 'struct' | 'union';
      readonly tag?: string;
      readonly members: readonly PtypeMember[];
      readonly suffix?: string;
    }
  | {
      readonly kind: 'enum';
      readonly tag?: string;
      readonly enumerators: readonly PtypeEnumerator[];
      readonly suffix?: string;
    }
  | {
      readonly kind: 'function';
      readonly returnType: string;
      readonly params: readonly string[];
      readonly variadic?: boolean;
    };

export interface ListLine {
  readonly line: number;
  readonly text: string;
  readonly current?: boolean;
}

export type HelpTopic =
  | 'run'
  | 'start'
  | 'continue'
  | 'next'
  | 'step'
  | 'finish'
  | 'kill'
  | 'quit'
  | 'break'
  | 'watch'
  | 'delete'
  | 'info'
  | 'print'
  | 'display'
  | 'undisplay'
  | 'set'
  | 'x'
  | 'ptype'
  | 'backtrace'
  | 'frame'
  | 'up'
  | 'down'
  | 'list'
  | 'help';

export interface FinishReturnInfo {
  readonly fn: string;
  readonly historyIndex?: number;
  readonly value?: DebugValue;
  readonly truncated?: boolean;
}

export type StopReason = 'start' | 'step' | 'next' | 'finish' | 'pause';

export type DebugAnswer =
  | {
      readonly kind: 'value';
      readonly historyIndex?: number;
      readonly value: DebugValue;
      readonly truncated?: boolean;
    }
  | {
      readonly kind: 'display_value';
      readonly id: number;
      readonly expr: string;
      readonly value?: DebugValue;
      readonly error?: DebugError;
      readonly truncated?: boolean;
    }
  | {
      readonly kind: 'breakpoint_set';
      readonly id: number;
      readonly kindTag: 'breakpoint' | 'watchpoint';
      readonly range?: Range;
      readonly expr?: string;
    }
  | {
      readonly kind: 'breakpoint_hit';
      readonly id: number;
      readonly frame: BacktraceFrame;
      readonly sourceLine?: string;
    }
  | {
      readonly kind: 'watchpoint_hit';
      readonly id: number;
      readonly expr: string;
      readonly oldValue: DebugValue;
      readonly newValue: DebugValue;
      readonly frame: BacktraceFrame;
      readonly sourceLine?: string;
      readonly truncated?: boolean;
    }
  | {
      readonly kind: 'watchpoint_deleted';
      readonly id: number;
      readonly reason: 'scope_left';
    }
  | {
      readonly kind: 'stopped';
      readonly frame: BacktraceFrame;
      readonly sourceLine?: string;
      readonly reason: StopReason;
      readonly returnInfo?: FinishReturnInfo;
    }
  | {
      readonly kind: 'diagnostic';
      readonly diagnostic: Diagnostic;
      readonly frame?: BacktraceFrame;
      readonly sourceLine?: string;
    }
  | { readonly kind: 'program_exited'; readonly status: number; readonly leaks?: LeakReport }
  | { readonly kind: 'program_killed' }
  | { readonly kind: 'program_starting' }
  | { readonly kind: 'breakpoints'; readonly items: readonly BreakpointInfo[] }
  | { readonly kind: 'deleted'; readonly ids: readonly number[] }
  | {
      readonly kind: 'display_set';
      readonly id: number;
      readonly expr: string;
      readonly value?: DebugValue;
      readonly error?: DebugError;
      readonly truncated?: boolean;
    }
  | {
      readonly kind: 'displays';
      readonly items: readonly { readonly id: number; readonly expr: string }[];
    }
  | { readonly kind: 'undisplayed'; readonly id?: number }
  | {
      readonly kind: 'locals';
      readonly entries: readonly NamedValue[];
      readonly truncated?: boolean;
    }
  | { readonly kind: 'args'; readonly entries: readonly NamedValue[]; readonly truncated?: boolean }
  | {
      readonly kind: 'backtrace';
      readonly frames: readonly BacktraceFrame[];
      readonly total: number;
      readonly selected: number;
    }
  | { readonly kind: 'frame'; readonly frame: BacktraceFrame; readonly sourceLine?: string }
  | {
      readonly kind: 'examine';
      readonly lines: readonly ExamineLine[];
      readonly truncated?: boolean;
      readonly error?: DebugError;
    }
  | {
      readonly kind: 'ptype';
      readonly typeText: string;
      readonly body?: PtypeBody;
      readonly truncated?: boolean;
    }
  | { readonly kind: 'list'; readonly lines: readonly ListLine[] }
  | {
      readonly kind: 'help';
      readonly topic?: HelpTopic;
      readonly topics?: readonly HelpTopic[];
    }
  | { readonly kind: 'error'; readonly error: DebugError };

export type DebugSessionState =
  | { readonly state: 'loading' }
  | { readonly state: 'running' }
  | { readonly state: 'waiting_input' }
  | {
      readonly state: 'paused';
      readonly location?: Range;
      readonly answers: readonly DebugAnswer[];
    }
  | { readonly state: 'ended'; readonly end: RunEnd };

export type DebugCommandResult =
  | {
      readonly kind: 'paused';
      readonly location?: Range;
      readonly answers: readonly DebugAnswer[];
    }
  | { readonly kind: 'running'; readonly answers: readonly DebugAnswer[] }
  | { readonly kind: 'quit' };
