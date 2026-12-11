import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {UrlMatchList} from '../../chrome/background/UrlMatchList.mjs';

// The MPV allowlist reuses the "Auto-enable URLs" entry syntax. Matching
// precedence (later lines override earlier ones) is the fragile part.

describe('parseEntry', () => {
  it('rejects empty lines and comments', () => {
    expect(UrlMatchList.parseEntry('')).toBeNull();
    expect(UrlMatchList.parseEntry('   ')).toBeNull();
    expect(UrlMatchList.parseEntry('# a comment')).toBeNull();
  });

  it('parses a plain prefix entry', () => {
    const entry = UrlMatchList.parseEntry('https://example.com/movie/');
    expect(entry).not.toBeNull();
    expect(entry.negative).toBe(false);
    expect(entry.regex).toBe(false);
    expect(entry.exclude_domain).toBe(false);
    expect(entry.match).toBe('https://example.com/movie/');
  });

  it('normalizes plain entries to lowercase', () => {
    const entry = UrlMatchList.parseEntry('https://EXAMPLE.com/Movie/');
    expect(entry.match).toBe('https://example.com/movie/');
  });

  it('parses regex entries with tilde prefix', () => {
    const entry = UrlMatchList.parseEntry('~^https:\\/\\/example\\.com\\/(movie|other)\\/');
    expect(entry.regex).toBe(true);
    expect(UrlMatchList.entryMatches(entry, 'https://example.com/movie/1')).toBe(true);
  });

  it('rejects invalid regex instead of throwing', () => {
    expect(UrlMatchList.parseEntry('~([unclosed')).toBeNull();
  });

  it.each(['~episode(?=/)', '~(episode)\\1', '~\\Aepisode', '~\\p{Letter}'])(
      'ignores unsupported regex %s', (line) => {
        expect(UrlMatchList.parseEntry(line)).toBeNull();
      });

  it('rejects numeric backreferences that RE2 can read as octal', () => {
    expect(UrlMatchList.parseEntry('~' + '(x)'.repeat(12) + '\\12')).toBeNull();
    const entry = UrlMatchList.parseEntry('~\\\\12');
    expect(UrlMatchList.entryMatches(entry, 'https://example.test/\\12')).toBe(true);
  });

  it('parses domain entries with dash prefix', () => {
    const entry = UrlMatchList.parseEntry('-example.com');
    expect(entry.exclude_domain).toBe(true);
    expect(entry.match).toBe('example.com');
  });

  it('parses negative entries with exclamation prefix', () => {
    const entry = UrlMatchList.parseEntry('!https://example.com/ads/');
    expect(entry.negative).toBe(true);
    expect(entry.match).toBe('https://example.com/ads/');
  });

  it('combines prefixes in any order', () => {
    const entry = UrlMatchList.parseEntry('!~^https://example.com/');
    expect(entry.negative).toBe(true);
    expect(entry.regex).toBe(true);
  });

  it('rejects an empty entry that is only prefixes', () => {
    expect(UrlMatchList.parseEntry('!')).toBeNull();
  });

  it('parses a trailing @anime/@movie content-type tag', () => {
    const anime = UrlMatchList.parseEntry('https://crunchyroll.com @anime');
    expect(anime.contentType).toBe('anime');
    expect(anime.match).toBe('https://crunchyroll.com');

    const movie = UrlMatchList.parseEntry('https://example.com/movie/ @MOVIE');
    expect(movie.contentType).toBe('movie');
    expect(movie.match).toBe('https://example.com/movie/');

    const native = UrlMatchList.parseEntry('youtube.com @Native');
    expect(native.contentType).toBe('native');
    expect(native.match).toBe('youtube.com');
  });

  it('leaves contentType null when no tag is present', () => {
    expect(UrlMatchList.parseEntry('https://example.com/').contentType).toBeNull();
  });

  it('combines a content-type tag with other prefixes', () => {
    const entry = UrlMatchList.parseEntry('!~^https://example\\.com/ @anime');
    expect(entry.negative).toBe(true);
    expect(entry.regex).toBe(true);
    expect(entry.contentType).toBe('anime');
  });

  it('rejects a line that is only a content-type tag', () => {
    expect(UrlMatchList.parseEntry('@anime')).toBeNull();
  });
});

describe('matches', () => {
  it('returns false for an empty list', () => {
    const list = new UrlMatchList();
    expect(list.matches('https://example.com/movie/1')).toBe(false);
  });

  it('returns false for empty or missing URLs', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://example.com/']);
    expect(list.matches('')).toBe(false);
    expect(list.matches(undefined)).toBe(false);
  });

  it('matches by prefix', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://example.com/movie/']);
    expect(list.matches('https://example.com/movie/1')).toBe(true);
    expect(list.matches('https://example.com/other/1')).toBe(false);
    expect(list.matches('https://other.com/movie/1')).toBe(false);
  });

  it('matches case-insensitively', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://example.com/movie/']);
    expect(list.matches('HTTPS://EXAMPLE.COM/MOVIE/1')).toBe(true);
  });

  // Users write a site as they see it: `crunchyroll.com` matched nothing, and the
  // options page's own example, `https://crunchyroll.com`, missed www.crunchyroll.com.
  it('takes a site without its scheme, on http and https', () => {
    const list = new UrlMatchList();
    list.setEntries(['crunchyroll.com']);
    expect(list.matches('https://crunchyroll.com/watch/1')).toBe(true);
    expect(list.matches('http://crunchyroll.com/')).toBe(true);
    expect(list.matches('ftp://crunchyroll.com/')).toBe(false);
    expect(list.matches('moz-extension://crunchyroll.com/')).toBe(false);
  });

  it('leaves out a leading www. on both sides', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://crunchyroll.com', 'www.example.com/movie/']);
    expect(list.matches('https://www.crunchyroll.com/watch/1')).toBe(true);
    expect(list.matches('https://example.com/movie/1')).toBe(true);
    expect(list.matches('https://www.example.com/movie/1')).toBe(true);
    expect(list.matches('https://example.com/other/1')).toBe(false);
    expect(list.matches('https://beta.crunchyroll.com/')).toBe(false);
  });

  it('keeps the scheme an entry names', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://example.com/']);
    expect(list.matches('http://example.com/movie')).toBe(false);
  });

  it('takes a site, not every host that starts with its name', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://crunchyroll.com', 'example.com:8080']);
    expect(list.matches('https://crunchyroll.com')).toBe(true);
    expect(list.matches('https://crunchyroll.com?x=1')).toBe(true);
    expect(list.matches('https://crunchyroll.com.evil.test/')).toBe(false);
    expect(list.matches('https://crunchyrolls.com/')).toBe(false);
    expect(list.matches('https://example.com:8080/v')).toBe(true);
    expect(list.matches('https://example.com:80800/v')).toBe(false);
  });

  it('matches by regex with tilde', () => {
    const list = new UrlMatchList();
    list.setEntries(['~^https:\\/\\/example\\.com\\/(movie|other)\\/']);
    expect(list.matches('https://example.com/movie/1')).toBe(true);
    expect(list.matches('https://example.com/other/2')).toBe(true);
    expect(list.matches('https://example.com/nope/1')).toBe(false);
  });

  it('matches by hostname with dash', () => {
    const list = new UrlMatchList();
    list.setEntries(['-example.com']);
    expect(list.matches('https://example.com/anything')).toBe(true);
    expect(list.matches('https://sub.example.com/anything')).toBe(false);
  });

  it('lets a later negative entry override an earlier positive one', () => {
    const list = new UrlMatchList();
    list.setEntries([
      'https://example.com/',
      '!https://example.com/ads/',
    ]);
    expect(list.matches('https://example.com/movie/1')).toBe(true);
    expect(list.matches('https://example.com/ads/banner')).toBe(false);
  });

  it('lets a later positive entry override an earlier negative one', () => {
    const list = new UrlMatchList();
    list.setEntries([
      '!https://example.com/',
      'https://example.com/ok/',
    ]);
    expect(list.matches('https://example.com/ok/1')).toBe(true);
    expect(list.matches('https://example.com/other/1')).toBe(false);
  });

  it('skips invalid entries instead of failing', () => {
    const list = new UrlMatchList();
    list.setEntries(['# comment', '   ', '~([broken', 'https://good.com/']);
    expect(list.entries).toHaveLength(1);
    expect(list.matches('https://good.com/x')).toBe(true);
  });

  it('tolerates null input', () => {
    const list = new UrlMatchList();
    list.setEntries(null);
    expect(list.entries).toHaveLength(0);
    expect(list.matches('https://example.com/')).toBe(false);
  });
});

describe('getContentType', () => {
  it('returns null when nothing matches', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://example.com/ @anime']);
    expect(list.getContentType('https://other.com/')).toBeNull();
  });

  it('returns the tag of the matching entry', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://crunchyroll.com @anime', 'https://netflix.com @movie', 'example.org @native']);
    expect(list.getContentType('https://crunchyroll.com/watch/1')).toBe('anime');
    expect(list.getContentType('https://netflix.com/watch/1')).toBe('movie');
    expect(list.getContentType('https://www.example.org/v/1')).toBe('native');
  });

  it('returns null when the matching entry carries no tag', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://example.com/']);
    expect(list.getContentType('https://example.com/x')).toBeNull();
  });

  it('lets a later untagged entry clear an earlier tag for the same prefix', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://example.com/ @anime', 'https://example.com/movies/']);
    expect(list.getContentType('https://example.com/movies/1')).toBeNull();
    expect(list.getContentType('https://example.com/other/1')).toBe('anime');
  });

  it('returns null for a negative entry even if tagged', () => {
    const list = new UrlMatchList();
    list.setEntries(['!https://example.com/ads/ @anime']);
    expect(list.getContentType('https://example.com/ads/1')).toBeNull();
  });
});

// A regex entry with nothing after the `~` is the empty regex, which matches every URL:
// one stray line put every site on the list, or took every site off it (`!~`). The
// Auto-enable URLs list had the same flaw in its own copy of the parser.
describe('an empty regex entry', () => {
  it.each(['~', '!~', '~ @anime', '!~~'])('%s is rejected, not a catch-all', (raw) => {
    expect(UrlMatchList.parseEntry(raw)).toBeNull();
  });

  it('does not put every page on the list', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://example.com/', '~']);
    expect(list.matches('https://bank.example/')).toBe(false);
    expect(list.matches('https://example.com/watch')).toBe(true);
  });

  it('does not take every page off the list', () => {
    const list = new UrlMatchList();
    list.setEntries(['https://example.com/', '!~']);
    expect(list.matches('https://example.com/watch')).toBe(true);
  });
});

// A `-domain` entry is parsed by giving a bare hostname a scheme. The check for one was
// case-sensitive, so `-HTTPS://example.com` became http://HTTPS://example.com, hostname
// "https", and the entry matched nothing.
describe('a domain entry written with a scheme', () => {
  it.each(['-HTTP://Example.com', '-Https://example.com/some/page', '-https://example.com', '-example.com'])(
      '%s matches by the hostname example.com', (raw) => {
        expect(UrlMatchList.parseEntry(raw).match).toBe('example.com');
      });
});

// For the Auto-enable URLs list, `-domain` leaves the site alone: not auto-enabled, its manifest
// links not redirected.
describe('domainEntriesExclude (the Auto-enable URLs list)', () => {
  it('makes a -domain entry an exclusion', () => {
    const list = new UrlMatchList({domainEntriesExclude: true});
    list.setEntries(['https://', '-github.com']);
    expect(list.matches('https://github.com/user/repo/blob/main/4k.m3u8')).toBe(false);
    expect(list.matches('https://example.com/')).toBe(true);
  });

  it('keeps the later-line-wins order', () => {
    const later = new UrlMatchList({domainEntriesExclude: true});
    later.setEntries(['-github.com', 'https://github.com/']);
    expect(later.matches('https://github.com/x')).toBe(true);
  });

  it('lists the excluded hostnames for the redirect rule', () => {
    // The hostname literal has no dot before its TLD except the one separating
    // host and TLD, so CodeQL's js/incomplete-hostname-regexp (which sees the
    // string flow into the `~`-regex branch's `new RegExp`) leaves it alone.
    // URL parsing ignores the case and the path, still proving both.
    const list = new UrlMatchList({domainEntriesExclude: true});
    list.setEntries(['https://example.com/', '-github.com', '-HTTPS://CDN-Example.org/x', '~^https://a\\.b/']);
    expect(list.excludedDomains()).toEqual(['github.com', 'cdn-example.org']);
  });

  it('leaves the MPV allowlist\'s -domain a hostname match', () => {
    const list = new UrlMatchList();
    list.setEntries(['-example.com']);
    expect(list.matches('https://example.com/watch')).toBe(true);
  });
});

// Two lists share this syntax. background.mjs once had its own parser for the Auto-enable
// URLs list, and it drifted: it dropped -domain lines and accepted a lone `~`. Both lists
// now go through this class; this keeps a second parser from coming back.
// The MPV allowlist went to MpvMode.mjs with the rest of MPV mode.
describe('background.mjs and MpvMode.mjs', () => {
  const source = ['background.mjs', 'MpvMode.mjs'].map((name) =>
    fs.readFileSync(path.resolve(import.meta.dirname, '../../chrome/background/' + name), 'utf8')).join('\n');

  it('builds both URL lists from UrlMatchList', () => {
    expect(source).toMatch(/const AutoEnableList = new UrlMatchList\(\{domainEntriesExclude: true\}\);/);
    expect(source).toMatch(/const MpvAllowlist = new UrlMatchList\(\);/);
  });

  it('has no list parser of its own', () => {
    expect(source).not.toMatch(/exclude_domain|urlStr\[0\] === '[!~-]'/);
  });
});

// Firefox gives a page's address with its host in punycode (https://xn--bcher-kva.example/),
// and a plain entry was compared as typed: `bücher.example` on either list matched nothing.
// A `-domain` entry went through URL and worked.
describe('a site written in Unicode', () => {
  it('matches its pages, which Firefox gives in punycode', () => {
    const list = new UrlMatchList();
    list.setEntries(['bücher.example', 'https://www.Münchner.example/filme/', 'kinö.example:8080']);
    expect(list.matches(new URL('https://bücher.example/x').href)).toBe(true);
    expect(list.matches('https://www.xn--bcher-kva.example/')).toBe(true);
    expect(list.matches(new URL('https://münchner.example/filme/1').href)).toBe(true);
    expect(list.matches(new URL('https://münchner.example/serien/1').href)).toBe(false);
    expect(list.matches(new URL('https://kinö.example:8080/v').href)).toBe(true);
    expect(list.matches(new URL('https://kinö.example/v').href)).toBe(false);
    expect(list.matches('https://xn--bcher-kva.example.evil.test/')).toBe(false);
  });

  it('keeps the rest of the entry as written', () => {
    expect(UrlMatchList.parseEntry('Bücher.example/Filme/?a=1 @movie').match).toBe('xn--bcher-kva.example/filme/?a=1');
    expect(UrlMatchList.parseEntry('https://example.com/movie/').match).toBe('https://example.com/movie/');
  });
});

// The text after a page's scheme starts with its user name and password, when it has them:
// `example.com` matched https://example.com:x@evil.com/, a page of evil.com, as the ':' after
// the user name read as the start of a port.
describe('a page whose address has a user name', () => {
  it('is matched by its host, not by the user name', () => {
    const list = new UrlMatchList();
    list.setEntries(['example.com', 'https://crunchyroll.com', 'site.test:8080', 'films.test/watch/']);
    expect(list.matches('https://example.com:x@evil.com/')).toBe(false);
    expect(list.matches('https://example.com@evil.com/')).toBe(false);
    expect(list.matches('https://www.example.com:x@evil.com/watch')).toBe(false);
    expect(list.matches('https://crunchyroll.com:pw@evil.test/watch/1')).toBe(false);
    expect(list.matches('https://site.test:8080:x@evil.com/')).toBe(false);
    // The page of the site itself, a user name before it or not.
    expect(list.matches('https://user:pw@example.com/watch')).toBe(true);
    expect(list.matches('https://site.test:8080/v')).toBe(true);
    expect(list.matches('https://u@films.test/watch/1')).toBe(true);
    expect(list.matches('https://films.test/other/1')).toBe(false);
  });
});

describe('an entry that is only "www."', () => {
  it('matches no page, not every one', () => {
    // A site left at "www." matches nothing, not every page; a scheme alone still means every page
    // of it.
    const list = new UrlMatchList();
    list.setEntries(['www.']);
    expect(list.matches('https://example.com/')).toBe(false);
    expect(list.matches('https://www.example.com/')).toBe(false);
    list.setEntries(['https://www.']);
    expect(list.matches('https://example.com/')).toBe(false);
    list.setEntries(['https://']);
    expect(list.matches('https://example.com/')).toBe(true);
  });
});
