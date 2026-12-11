import fs from 'fs';
import path from 'path';
import * as url from 'url';

const __dirname = url.fileURLToPath(new URL('.', import.meta.url));
const chromeSourceDir = path.resolve(__dirname, 'chrome');
const localesPath = path.join(chromeSourceDir, '_locales');
const combinedLocalesFile = path.join(__dirname, 'combined-locales.json');
const defaultLanguage = 'en';
// Match the locale codes accepted by generate-locales.mjs.
const LANG_SHAPE = /^[a-z]{2,3}(?:[-_][A-Za-z]{4})?(?:[-_](?:[A-Z]{2}|\d{3}))?$/;

function sortLocales(locales) {
  const sortedLocales = new Map();
  // Set english as the first locale
  if (locales.has(defaultLanguage)) {
    sortedLocales.set(defaultLanguage, locales.get(defaultLanguage));
  }

  Array.from(locales.keys()).sort().forEach((key) => {
    if (key === defaultLanguage) {
      return;
    }
    sortedLocales.set(key, locales.get(key));
  });
  return sortedLocales;
}

function getLocalesFromMultiPath() {
  const locales = new Map();
  const localesFolders = fs.readdirSync(localesPath);

  for (const localeFolder of localesFolders) {
    const messagesPath = path.join(localesPath, localeFolder, 'messages.json');
    // check if file exists
    if (!fs.existsSync(messagesPath)) {
      continue;
    }

    const messages = JSON.parse(fs.readFileSync(messagesPath, 'utf8'));
    const translationMap = new Map();
    Object.keys(messages).forEach((key) => {
      translationMap.set(key, messages[key]);
    });
    locales.set(localeFolder, translationMap);
  }
  return sortLocales(locales);
}

function getLocalesFromCombinedFile() {
  // No file (deleted to regenerate it, say): no combined locales. This returned undefined,
  // and the key check below threw on it, failing every build (#178).
  if (!fs.existsSync(combinedLocalesFile)) {
    return new Map();
  }

  const locales = new Map();
  const messages = JSON.parse(fs.readFileSync(combinedLocalesFile, 'utf8'));
  Object.entries(messages).forEach(([translationKey, values]) => {
    Object.entries(values).forEach(([locale, translation]) => {
      if (locale.endsWith('_description')) {
        return;
      }

      if (!locales.has(locale)) {
        locales.set(locale, new Map());
      }

      const obj = {
        message: translation,
      };

      if (Object.hasOwn(values, `${locale}_description`)) {
        obj.description = values[`${locale}_description`];
      } else if (locale === defaultLanguage && Object.hasOwn(values, 'description')) {
        obj.description = values.description;
      }

      locales.get(locale).set(translationKey, obj);
    });
  });

  return sortLocales(locales);
}

function saveLocalesToMultiPath(locales, whiteList) {
  // Refuse links in the output path. lstat checks each entry itself, without following it.
  if (!fs.lstatSync(chromeSourceDir).isDirectory() || !fs.lstatSync(localesPath).isDirectory()) {
    throw new Error('Expected chrome and chrome/_locales to be directories, without symlinks');
  }

  const destinations = [];
  for (const [locale, translations] of locales.entries()) {
    if (whiteList && !whiteList.includes(locale)) {
      continue;
    }
    if (!LANG_SHAPE.test(locale)) {
      throw new Error(`Invalid locale code: ${JSON.stringify(locale)}`);
    }
    const folderPath = path.join(localesPath, locale);
    const folder = fs.lstatSync(folderPath, {throwIfNoEntry: false});
    if (folder && !folder.isDirectory()) {
      throw new Error(`Expected a directory without symlinks for locale ${locale}`);
    }
    const messagesPath = path.join(folderPath, 'messages.json');
    const file = fs.lstatSync(messagesPath, {throwIfNoEntry: false});
    if (file && (!file.isFile() || file.nlink !== 1)) {
      throw new Error(`Expected a regular file without links for locale ${locale}: messages.json`);
    }
    destinations.push({folderPath, messagesPath, translations, createFolder: !folder});
  }

  for (const {folderPath, messagesPath, translations, createFolder} of destinations) {
    if (createFolder) {
      fs.mkdirSync(folderPath);
    }
    const messages = {};
    for (const [key, value] of translations.entries()) {
      messages[key] = value;
    }
    fs.writeFileSync(messagesPath, JSON.stringify(messages, null, 4));
  }
}

function saveLocalesToCombinedFile(locales, whiteList) {
  const messages = {};
  for (const [locale, translations] of locales.entries()) {
    if (whiteList && !whiteList.includes(locale)) {
      continue;
    }
    for (const [key, value] of translations.entries()) {
      if (!Object.hasOwn(messages, key)) {
        messages[key] = {};
      }
      messages[key][locale] = value.message;
      if (Object.hasOwn(value, 'description')) {
        if (locale === defaultLanguage) {
          messages[key].description = value.description;
        } else {
          messages[key][`${locale}_description`] = value.description;
        }
      }
    }
  }
  fs.writeFileSync(combinedLocalesFile, JSON.stringify(messages, null, 2) + '\n');
}

function checkLocaleKeys(locales) {
  if (locales.size === 0) {
    return;
  }
  const defaultLocale = locales.get(defaultLanguage);
  const defaultLocaleKeys = new Set(defaultLocale.keys());
  for (const [locale, translations] of locales.entries()) {
    if (locale === defaultLanguage) {
      continue;
    }
    const localeKeys = new Set(translations.keys());
    const missingKeys = defaultLocaleKeys.difference(localeKeys);
    if (missingKeys.size > 0) {
      console.log(`Missing keys in ${locale}:`, Array.from(missingKeys));
    }

    const extraKeys = localeKeys.difference(defaultLocaleKeys);
    if (extraKeys.size > 0) {
      console.log(`Extra keys in ${locale}:`, Array.from(extraKeys));
    }
  }
}

// Get arguments. The first bad one is reported and ends the run with status 1 through
// process.exitCode, so nothing below runs: CodeQL takes a process.exit() that an argument
// leads to for a security decision (js/user-controlled-bypass).
const args = process.argv.slice(2);
let combine = false;
let split = false;
let whiteList = null;
let argError = null;
for (let i = 0; i < args.length && !argError; i++) {
  if (args[i] === '--whitelist') {
    if (!args[i + 1] || args[i + 1].startsWith('--')) {
      argError = ['--whitelist needs a comma-separated list of locales, e.g. --whitelist en,de'];
    } else {
      whiteList = args[i + 1].split(',');
      i++;
    }
  } else if (args[i] === '--split') {
    split = true;
  } else if (args[i] === '--combine') {
    combine = true;
  } else {
    argError = ['Invalid argument:', args[i]];
  }
}

if (argError) {
  console.log(...argError);
  process.exitCode = 1;
} else {
  main();
}

function main() {
  if (combine && split) {
    console.log('Cannot combine and split at the same time');
    process.exit(1);
  }


  const localesCombined = getLocalesFromCombinedFile();
  const localesMulti = getLocalesFromMultiPath();

  if (split && localesCombined.size === 0) {
    console.log(`Nothing to split: ${path.basename(combinedLocalesFile)} is missing or empty`);
    process.exit(1);
  }

  console.log('Checking locale keys');
  checkLocaleKeys(localesMulti);
  checkLocaleKeys(localesCombined);

  if (combine) {
    console.log('Combining locales');
    localesMulti.forEach((translations, locale) => {
      localesCombined.set(locale, translations);
    });
    // delete locales not found in multi
    for (const locale of localesCombined.keys()) {
      if (!localesMulti.has(locale)) {
        localesCombined.delete(locale);
      }
    }
    saveLocalesToCombinedFile(localesCombined, whiteList);
  }

  if (split) {
    console.log('Splitting locales');
    localesCombined.forEach((translations, locale) => {
      localesMulti.set(locale, translations);
    });
    saveLocalesToMultiPath(localesMulti, whiteList);
  }
}
