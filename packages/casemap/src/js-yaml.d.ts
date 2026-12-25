// Minimal types for the part of js-yaml 4 that casemap uses (avoids adding @types/js-yaml).
declare module 'js-yaml' {
  export function load(input: string, options?: { filename?: string }): unknown;
  export class YAMLException extends Error {}
}
