import { posix } from 'node:path';
import type { CodeNode } from '../model.js';
import type { FileFacts } from '../parse/facts.js';

/**
 * Ngôn ngữ phân giải tên theo package/namespace thay vì theo file:
 * - Go: package = thư mục; import theo đường dẫn module (khớp phần đuôi với thư mục).
 * - Java/Kotlin: `package a.b`; `import a.b.C`, `import a.b.*`.
 * - C#: `namespace A.B`; `using A.B` (mở cả namespace), namespace cha cũng thấy được.
 * - PHP: `namespace App\Models` (chuẩn hoá thành `App.Models`); `use App\Models\User`.
 * - Rust: đường dẫn module tính từ thư mục `src/` (`crate.orders.service`); `use crate::x::y`.
 * - Ruby, C/C++, Swift: một phạm vi chung cho cả repo (Ruby autoload, C liên kết theo tên).
 * Mọi tên trong cùng package nhìn thấy nhau, kể cả ở file khác.
 */
export const PACKAGE_LANGUAGES = new Set(['go', 'java', 'kotlin', 'csharp', 'php', 'ruby', 'rust', 'cpp', 'swift', 'dart']);

/** Ngôn ngữ mà import trỏ tới file (C/C++ `#include`, Ruby `require_relative`, Dart `import 'x.dart'`). */
export const FILE_IMPORT_LANGUAGES = new Set(['cpp', 'ruby', 'dart']);

/** Ngôn ngữ mà namespace cha cũng nằm trong phạm vi (C# `namespace A.B` thấy kiểu trong `A`). */
const PARENT_SCOPE_LANGUAGES = new Set(['csharp']);

/** Đuôi file thử khi import theo đường dẫn. */
const FILE_EXTENSIONS: Record<string, readonly string[]> = {
  cpp: ['', '.h', '.hpp', '.hh', '.hxx', '.c', '.cc', '.cpp', '.cxx'],
  ruby: ['', '.rb'],
  dart: ['', '.dart'],
};

interface UnitLike {
  path: string;
  language: string;
  nodes: readonly CodeNode[];
  facts: FileFacts;
}

const SEP = '\u0000';

export class PackageIndex {
  private readonly symbols = new Map<string, CodeNode[]>();
  private readonly prefixes = new Set<string>();
  private readonly files = new Map<string, string[]>();
  private readonly packagesByLang = new Map<string, string[]>();
  private readonly cache = new Map<string, string[]>();
  private readonly paths = new Set<string>();
  /** tên file -> các đường dẫn (tra `#include "x.h"` không tương đối). */
  private readonly byBase = new Map<string, string[]>();

  constructor(units: readonly UnitLike[]) {
    for (const u of units) {
      if (!PACKAGE_LANGUAGES.has(u.language)) continue;
      this.paths.add(u.path);
      const base = posix.basename(u.path);
      this.byBase.set(base, [...(this.byBase.get(base) ?? []), u.path]);
      const pkg = u.facts.package;
      if (pkg === undefined) continue;
      const fileKey = `${u.language}${SEP}${pkg}`;
      const list = this.files.get(fileKey);
      if (list) list.push(u.path);
      else {
        this.files.set(fileKey, [u.path]);
        this.packagesByLang.set(u.language, [...(this.packagesByLang.get(u.language) ?? []), pkg]);
      }
      for (const n of u.nodes) {
        if (n.kind === 'file' || n.kind === 'folder' || n.kind === 'route' || n.kind === 'table') continue;
        const key = `${fileKey}${SEP}${n.qualifiedName}`;
        const at = this.symbols.get(key);
        if (at) at.push(n);
        else this.symbols.set(key, [n]);
        const parts = n.qualifiedName.split('.');
        for (let i = 1; i < parts.length; i++) this.prefixes.add(`${fileKey}${SEP}${parts.slice(0, i).join('.')}`);
      }
    }
  }

  /** Package của file và (nếu ngôn ngữ cho phép) các package cha. */
  scopeOf(language: string, pkg: string | undefined): string[] {
    if (pkg === undefined) return [];
    if (!PARENT_SCOPE_LANGUAGES.has(language)) return [pkg];
    const parts = pkg.split('.');
    const out: string[] = [];
    for (let i = parts.length; i >= 1; i--) out.push(parts.slice(0, i).join('.'));
    return out;
  }

  /** Package khớp một import. Go: thư mục là phần đuôi dài nhất của đường dẫn import. */
  packagesFor(language: string, source: string): string[] {
    const key = `${language}${SEP}${source}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    let out: string[] = [];
    if (this.files.has(key)) out = [source];
    else if (language === 'go') {
      let best = '';
      for (const p of this.packagesByLang.get(language) ?? []) {
        if (p.length > best.length && p !== '.' && (source === p || source.endsWith(`/${p}`))) best = p;
      }
      if (best) out = [best];
    }
    this.cache.set(key, out);
    return out;
  }

  /** Node có tên đầy đủ `qn` trong các package; `prefix` khi `qn` là tiền tố của tên khác (namespace con, class lồng). */
  lookup(language: string, pkgs: readonly string[], qn: string): { nodes: CodeNode[]; prefix: boolean } {
    const nodes: CodeNode[] = [];
    let prefix = false;
    for (const p of pkgs) {
      const key = `${language}${SEP}${p}${SEP}${qn}`;
      for (const n of this.symbols.get(key) ?? []) if (!nodes.includes(n)) nodes.push(n);
      if (this.prefixes.has(key)) prefix = true;
    }
    return { nodes, prefix };
  }

  /** Package con trực tiếp `pkg.name` có tồn tại không (Rust `crate::orders`, Java package con). */
  subPackages(language: string, pkgs: readonly string[], name: string): string[] {
    if (language === 'go') return [];
    return pkgs.map((p) => (p ? `${p}.${name}` : name)).filter((p) => this.files.has(`${language}${SEP}${p}`));
  }

  /** Package `root` và mọi package con của nó (Rust: mọi module của một crate). */
  packagesUnder(language: string, root: string): string[] {
    return (this.packagesByLang.get(language) ?? []).filter((p) => p === root || p.startsWith(`${root}.`));
  }

  filesOf(language: string, pkgs: readonly string[]): string[] {
    return pkgs.flatMap((p) => this.files.get(`${language}${SEP}${p}`) ?? []);
  }

  /** `#include "x.h"`, `require_relative '../x'`: tương đối với file trước, rồi theo phần đuôi đường dẫn. */
  resolveFile(language: string, from: string, source: string): string | undefined {
    const exts = FILE_EXTENSIONS[language] ?? [''];
    const clean = source.replace(/^\/+/, '');
    const relBase = posix.normalize(posix.join(posix.dirname(from), source));
    for (const ext of exts) if (this.paths.has(relBase + ext)) return relBase + ext;
    if (source.startsWith('.')) return undefined;
    for (const ext of exts) {
      const want = clean + ext;
      const hits = (this.byBase.get(posix.basename(want)) ?? []).filter((p) => p === want || p.endsWith(`/${want}`));
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) return hits.sort((a, b) => a.length - b.length)[0];
    }
    return undefined;
  }
}
