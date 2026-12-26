import {describe, expect, it} from 'vitest';
import {FirstByteWait} from '../../chrome/player/network/FirstByteWait.mjs';

describe('FirstByteWait', () => {
  it('waits as long as ever until three answers of that host tell, then many times as long as they took', () => {
    const wait = new FirstByteWait();
    wait.note('a.example', 900);
    wait.note('a.example', 1000.5);
    expect(wait.of('a.example', 30000)).toBe(30000);
    wait.note('a.example', 200);
    expect(wait.of('a.example', 30000)).toBe(8004);
    expect(wait.of('b.example', 30000)).toBe(30000);
  });

  it('is never under 5 s, and never over the usual wait', () => {
    const wait = new FirstByteWait();
    for (let i = 0; i < 3; i++) {
      wait.note('fast.example', 40);
      wait.note('slow.example', 10000);
    }
    expect(wait.of('fast.example', 30000)).toBe(5000);
    expect(wait.of('slow.example', 30000)).toBe(30000);
  });

  it('forgets an answer after eight more', () => {
    const wait = new FirstByteWait();
    wait.note('a.example', 3000);
    for (let i = 0; i < 7; i++) wait.note('a.example', 100);
    expect(wait.of('a.example', 30000)).toBe(24000);
    wait.note('a.example', 100);
    expect(wait.of('a.example', 30000)).toBe(5000);
  });
});
