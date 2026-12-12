import {afterEach, describe, expect, it, vi} from 'vitest';
import {Localize} from '../../chrome/player/modules/Localize.mjs';
import {resumedMessage} from '../../chrome/player/ui/PlaybackNotices.mjs';
import {StringUtils} from '../../chrome/player/utils/StringUtils.mjs';

// The player started a video where it was left (on by default) without a word: it names the key that goes to the start.

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resumedMessage', () => {
  it('names the time and the key that goes to the start, or only the time when that action has no key', () => {
    const message = vi.spyOn(Localize, 'getMessage').mockImplementation((key) => key);
    expect(resumedMessage(754, new Map([['GoToStart', 'Digit0']]))).toBe('player_resumed_key');
    expect(message).toHaveBeenLastCalledWith('player_resumed_key', [StringUtils.formatTime(754), '0']);
    expect(resumedMessage(754, new Map([['GoToStart', 'None']]))).toBe('player_resumed');
    expect(message).toHaveBeenLastCalledWith('player_resumed', [StringUtils.formatTime(754)]);
    expect(resumedMessage(754, undefined)).toBe('player_resumed');
  });
});
