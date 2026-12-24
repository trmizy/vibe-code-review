import { describe, expect, it } from 'vitest';
import { arg, positional, restoreMsysPath } from '../src/cliArgs.js';

describe('tham số CLI', () => {
  it('cờ bật/tắt không nuốt token phía sau', () => {
    const args = ['.', 'create', '--json', '--limit', '3'];
    expect(positional(args)).toEqual(['.', 'create']);
    expect(arg(args, '--limit')).toBe('3');
  });

  it('cờ có giá trị bỏ qua giá trị của nó, dù đứng ở đâu', () => {
    expect(positional(['--filter', 'api', '.', 'POST', '/orders', '--json'])).toEqual(['.', 'POST', '/orders']);
    expect(positional(['.', '--no-callers', 'calc', '--scope', 'all', '--no-schema'])).toEqual(['.', 'calc']);
  });

  it('từ khóa bị Git Bash đổi thành đường dẫn Windows được trả lại dạng gốc', () => {
    expect(restoreMsysPath('C:/Program Files/Git/internal/exercises/muscle-profiles')).toBe('/internal/exercises/muscle-profiles');
    expect(restoreMsysPath('D:/msys64/sessions/:id')).toBe('/sessions/:id');
    expect(restoreMsysPath('muscle-profiles')).toBe('muscle-profiles');
    expect(restoreMsysPath('C:/D_Backup/project/src/a.ts')).toBe('C:/D_Backup/project/src/a.ts');
  });
});
