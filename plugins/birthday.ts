// plugins/birthday.ts

import moment from 'moment-timezone';

import { printLog }    from '../lib/print.js';
import isOwnerOrSudo   from '../lib/isOwner.js';
import isAdmin         from '../lib/isAdmin.js';
import { createStore } from '../lib/pluginStore.js';
import bus             from '../lib/pluginBus.js';

// ── Constants ─────────────────────────────────────────────────────────────────

const TIMEZONE = 'Africa/Lagos';

const DEFAULT_SETTINGS = {
  enableReminders:        true,
  enableAutoWishes:       true,
  reminderDays:           [7, 3, 1],
  reminderTime:           '09:00',
  wishTime:               '00:01',
  enableGroupReminders:   true,
  enablePrivateReminders: true,
  reminderGroups:         [] as string[],
  adminNumbers:           [] as string[],
};

const MONTH_NAMES = [
  '', 'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

const MONTH_MAP: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7,
  aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

// ── Types ─────────────────────────────────────────────────────────────────────

interface BirthdaySettings {
  enableReminders:        boolean;
  enableAutoWishes:       boolean;
  reminderDays:           number[];
  reminderTime:           string;
  wishTime:               string;
  enableGroupReminders:   boolean;
  enablePrivateReminders: boolean;
  reminderGroups:         string[];
  adminNumbers:           string[];
  loaded?:                boolean;
}

interface ParsedBirthday {
  day:         number;
  month:       number;
  year:        number | null;
  monthName:   string;
  displayDate: string;
  searchKey:   string;
  age:         number | null;
}

interface BirthdayDoc {
  userId:            string;
  name:              string;
  phone?:            string;
  birthday:          ParsedBirthday;
  lastUpdated:       string;
  updateHistory:     any[];
  birthdayImageUrl?: string;
  imageSetAt?:       string;
}

// ── Storage ───────────────────────────────────────────────────────────────────

const db             = createStore('birthdays');
const dbBirthdays    = db;
const dbSettings     = db.table!('settings');
const dbWishesLog    = db.table!('wishes_log');
const dbRemindersLog = db.table!('reminders_log');
const dbAdminGroup   = db.table!('admin_group');

// ── State ─────────────────────────────────────────────────────────────────────

let birthdaySettings: BirthdaySettings = { ...DEFAULT_SETTINGS, loaded: false };
let busListenerRegistered = false;

// ── Self-arming daily guard state ─────────────────────────────────────────────
// The guard is dormant by default. It only wakes up (starts ticking) on a date
// that actually has a wish or reminder due, and disarms itself the moment all
// of that date's tasks are confirmed sent (or give up after a retry cap) —
// it never polls on ordinary days with nothing scheduled.

const GUARD_TICK_MS     = 60 * 1000; // how often the guard checks in, once armed
const GUARD_MAX_RETRIES = 60;        // real send attempts per task per day before giving up (~1 hour of ticks)

let guardInterval: NodeJS.Timeout | null = null;
let guardDate:     string | null         = null;
let guardTicking                          = false; // prevents overlapping ticks

// Always the most recent live socket. The guard's setInterval used to capture the socket it was
// armed with; after a reconnect that socket is dead and every send failed silently.
let currentSock: any = null;

const wishRetryCounts:     Record<string, number> = {};
const reminderRetryCounts: Record<string, number> = {};

// ── Settings persistence ──────────────────────────────────────────────────────

async function loadSettings(): Promise<void> {
  try {
    const saved = await dbSettings.get('config');
    if (saved) {
      birthdaySettings = { ...DEFAULT_SETTINGS, ...saved, loaded: true };
    } else {
      birthdaySettings = { ...DEFAULT_SETTINGS, loaded: true };
    }
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] loadSettings error: ${e.message}`);
    birthdaySettings = { ...DEFAULT_SETTINGS, loaded: true };
  }
}

async function saveSettings(): Promise<void> {
  try {
    const toSave = { ...birthdaySettings };
    delete toSave.loaded;
    await dbSettings.set('config', toSave);
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] saveSettings error: ${e.message}`);
  }
}

// ── Admin group helpers ───────────────────────────────────────────────────────

async function getAdminGroupId(): Promise<string | null> {
  try {
    const record = await dbAdminGroup.get('config');
    return (record as any)?.groupId || null;
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] getAdminGroupId error: ${e.message}`);
    return null;
  }
}

async function setAdminGroupId(groupId: string): Promise<void> {
  try {
    await dbAdminGroup.set('config', { groupId, setAt: new Date().toISOString() });
    printLog('success', `[BIRTHDAY] Admin hub registered: ${groupId.split('@')[0]}`);
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] setAdminGroupId error: ${e.message}`);
  }
}

async function isFromAdminGroup(chatId: string): Promise<boolean> {
  const adminGroupId = await getAdminGroupId();
  if (!adminGroupId) return false;
  return chatId === adminGroupId;
}

// ── Birthday CRUD ─────────────────────────────────────────────────────────────

async function getAllBirthdays(): Promise<Record<string, BirthdayDoc>> {
  try {
    return await dbBirthdays.getAll();
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] getAllBirthdays error: ${e.message}`);
    return {};
  }
}

async function getBirthdayData(userId: string): Promise<BirthdayDoc | null> {
  try {
    return await dbBirthdays.get(userId);
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] getBirthdayData error: ${e.message}`);
    return null;
  }
}

async function saveBirthdayData(
  userId: string,
  name: string,
  dobStringOrParsed: string | ParsedBirthday,
  phone?: string
): Promise<boolean> {
  try {
    let parsed: ParsedBirthday | null;
    if (typeof dobStringOrParsed === 'string') {
      parsed = parseDOB(dobStringOrParsed);
    } else {
      parsed = dobStringOrParsed;
    }

    if (!parsed) {
      printLog('warning', `[BIRTHDAY] Could not parse DOB for ${name}`);
      return false;
    }

    const now      = new Date().toISOString();
    const existing = await dbBirthdays.get(userId) as BirthdayDoc | null;

    let historyEntry: any;
    if (!existing) {
      historyEntry = { type: 'initial', name, birthday: parsed, timestamp: now };
    } else {
      const prevBirthday = existing.birthday || {} as any;
      const dateChanged  = prevBirthday.searchKey !== parsed.searchKey;
      historyEntry = {
        type:             dateChanged ? 'birthday_change' : 'name_update',
        previousName:     existing.name,
        previousBirthday: prevBirthday,
        newName:          name,
        newBirthday:      parsed,
        timestamp:        now
      };
    }

    const updateHistory = existing?.updateHistory
      ? [...existing.updateHistory, historyEntry]
      : [historyEntry];

    const doc: BirthdayDoc = {
      userId,
      name,
      // Prefer newly resolved phone; fall back to previously stored one
      ...(phone || existing?.phone ? { phone: phone || existing!.phone } : {}),
      birthday:      parsed,
      lastUpdated:   now,
      updateHistory,
      // Preserve existing photo if set — updating name/dob must not wipe it
      ...(existing?.birthdayImageUrl ? { birthdayImageUrl: existing.birthdayImageUrl } : {}),
      ...(existing?.imageSetAt       ? { imageSetAt:       existing.imageSetAt       } : {}),
    };

    await dbBirthdays.set(userId, doc);

    const action = !existing
      ? 'Created'
      : historyEntry.type === 'birthday_change' ? 'Date changed' : 'Updated';
    printLog('success', `[BIRTHDAY] 🎂 ${action} birthday for ${name} (${parsed.displayDate})`);
    return true;
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] saveBirthdayData error: ${e.message}`);
    return false;
  }
}

// ── Photo helpers ─────────────────────────────────────────────────────────────

async function findByPhone(phone: string, sock?: any): Promise<BirthdayDoc | null> {
  try {
    const clean = phone.replace(/\D/g, '');
    if (!clean) return null;
    const birthdays = await getAllBirthdays();
    const entry = Object.values(birthdays).find(b => {
      // 1. Fastest path — stored phone field
      if (b.phone && b.phone.replace(/\D/g, '') === clean) return true;
      // 2. Match against phone JID
      if (!b.userId.includes('@lid') && b.userId.replace('@s.whatsapp.net', '').replace(/\D/g, '') === clean) return true;
      // 3. For LID userIds, resolve via store and compare
      if (b.userId.includes('@lid') && sock) {
        const lidNorm = b.userId.split('@')[0].split(':')[0];
        const resolved =
          sock.store?.contacts?.[b.userId]?.phone ||
          sock.store?.lidToPhone?.[lidNorm];
        if (resolved && resolved.replace(/\D/g, '') === clean) return true;
      }
      return false;
    });
    return entry || null;
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] findByPhone error: ${e.message}`);
    return null;
  }
}

async function setPhoto(userId: string, url: string): Promise<boolean> {
  try {
    const existing = await dbBirthdays.get(userId) as BirthdayDoc | null;
    if (!existing) return false;
    await dbBirthdays.set(userId, {
      ...existing,
      birthdayImageUrl: url,
      imageSetAt:       new Date().toISOString()
    });
    printLog('success', `[BIRTHDAY] 🖼️ Photo saved for ${existing.name}`);
    return true;
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] setPhoto error: ${e.message}`);
    return false;
  }
}

async function removePhoto(userId: string): Promise<boolean> {
  try {
    const existing = await dbBirthdays.get(userId) as BirthdayDoc | null;
    if (!existing) return false;
    const updated: BirthdayDoc = { ...existing };
    delete updated.birthdayImageUrl;
    delete updated.imageSetAt;
    await dbBirthdays.set(userId, updated);
    printLog('success', `[BIRTHDAY] 🗑️ Photo removed for ${existing.name}`);
    return true;
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] removePhoto error: ${e.message}`);
    return false;
  }
}

// ── Query helpers ─────────────────────────────────────────────────────────────

async function getTodaysBirthdays(): Promise<BirthdayDoc[]> {
  try {
    const now       = moment.tz(TIMEZONE);
    const searchKey = `${String(now.month() + 1).padStart(2, '0')}-${String(now.date()).padStart(2, '0')}`;
    const birthdays = await getAllBirthdays();
    return Object.values(birthdays).filter(b => b.birthday?.searchKey === searchKey);
  } catch {
    return [];
  }
}

// Exact-day match — used by the reminder/wish scheduler.
async function getUpcomingBirthdays(daysAhead: number): Promise<BirthdayDoc[]> {
  try {
    const target    = moment.tz(TIMEZONE).add(daysAhead, 'days');
    const searchKey = `${String(target.month() + 1).padStart(2, '0')}-${String(target.date()).padStart(2, '0')}`;
    const birthdays = await getAllBirthdays();
    return Object.values(birthdays).filter(b => b.birthday?.searchKey === searchKey);
  } catch {
    return [];
  }
}

// Range-based count — used by status display so numbers match .birthday upcoming.
function countBirthdaysWithinDays(allBdays: Record<string, BirthdayDoc>, days: number): number {
  const now = moment.tz(TIMEZONE);
  return Object.values(allBdays).filter(entry => {
    const b        = entry.birthday;
    const nextBday = moment.tz({ year: now.year(), month: b.month - 1, date: b.day }, TIMEZONE);
    if (nextBday.isBefore(now, 'day')) nextBday.add(1, 'year');
    const daysUntil = nextBday.diff(now, 'days');
    return daysUntil >= 0 && daysUntil <= days;
  }).length;
}

function countBirthdaysExactDay(allBdays: Record<string, BirthdayDoc>, daysAhead: number): number {
  const now = moment.tz(TIMEZONE);
  return Object.values(allBdays).filter(entry => {
    const b        = entry.birthday;
    const nextBday = moment.tz({ year: now.year(), month: b.month - 1, date: b.day }, TIMEZONE);
    if (nextBday.isBefore(now, 'day')) nextBday.add(1, 'year');
    return nextBday.diff(now, 'days') === daysAhead;
  }).length;
}

// ── Wish / reminder log helpers ───────────────────────────────────────────────

async function getWishEntry(userId: string): Promise<any | null> {
  try {
    const today = moment.tz(TIMEZONE).format('YYYY-MM-DD');
    const log   = (await dbWishesLog.get('log') || {}) as any;
    return log[today]?.[userId] || null;
  } catch {
    return null;
  }
}

// "Done" means every configured destination got the wish. Old log entries have no
// `complete` flag and are treated as done.
async function hasWishedToday(userId: string): Promise<boolean> {
  const entry = await getWishEntry(userId);
  return !!entry && entry.complete !== false;
}

async function saveWishEntry(userId: string, name: string, delivered: string[], complete: boolean): Promise<void> {
  try {
    const today = moment.tz(TIMEZONE).format('YYYY-MM-DD');
    const log   = (await dbWishesLog.get('log') || {}) as any;
    if (!log[today]) log[today] = {};
    log[today][userId] = {
      name,
      timestamp:       new Date().toISOString(),
      successfulSends: delivered.length,
      delivered,
      complete,
    };
    await dbWishesLog.set('log', log);
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] saveWishEntry error: ${e.message}`);
  }
}

async function getReminderEntry(reminderKey: string): Promise<any | null> {
  try {
    const log = (await dbRemindersLog.get('log') || {}) as any;
    return log[reminderKey] || null;
  } catch {
    return null;
  }
}

async function hasReminderSent(reminderKey: string): Promise<boolean> {
  const entry = await getReminderEntry(reminderKey);
  return !!entry && entry.complete !== false;
}

async function saveReminderEntry(
  reminderKey: string, userId: string, daysAhead: number, delivered: string[], complete: boolean
): Promise<void> {
  try {
    const log        = (await dbRemindersLog.get('log') || {}) as any;
    log[reminderKey] = { userId, daysAhead, timestamp: new Date().toISOString(), delivered, complete };
    await dbRemindersLog.set('log', log);
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] saveReminderEntry error: ${e.message}`);
  }
}

async function runCleanup(): Promise<void> {
  try {
    const cutoff = moment.tz(TIMEZONE).subtract(365, 'days');

    const wishLog    = (await dbWishesLog.get('log') || {}) as any;
    let wishCleaned  = 0;
    for (const date of Object.keys(wishLog)) {
      if (moment.tz(date, TIMEZONE).isBefore(cutoff)) {
        delete wishLog[date];
        wishCleaned++;
      }
    }
    if (wishCleaned > 0) await dbWishesLog.set('log', wishLog);

    const remLog    = (await dbRemindersLog.get('log') || {}) as any;
    let remCleaned  = 0;
    for (const key of Object.keys(remLog)) {
      const dateMatch = key.match(/^(\d{4}-\d{2}-\d{2})/);
      if (dateMatch && moment.tz(dateMatch[1], TIMEZONE).isBefore(cutoff)) {
        delete remLog[key];
        remCleaned++;
      }
    }
    if (remCleaned > 0) await dbRemindersLog.set('log', remLog);

    printLog('info', `[BIRTHDAY] Cleanup done — wishes: ${wishCleaned}, reminders: ${remCleaned}`);
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] Cleanup error: ${e.message}`);
  }
}

// ── DOB parsing ───────────────────────────────────────────────────────────────

function parseDOB(dobString: string): ParsedBirthday | null {
  if (!dobString || typeof dobString !== 'string') return null;
  const clean = dobString.replace(/\*/g, '').replace(/\s+/g, ' ').trim();
  let day: number | undefined, month: number | undefined, year: number | null = null;

  const verboseMatch = clean.match(/([a-zA-Z]+)\s+(\d{1,2})(?:[,\s]+(\d{4}))?/);
  if (verboseMatch) {
    const monthKey = verboseMatch[1].toLowerCase();
    month = MONTH_MAP[monthKey];
    day   = parseInt(verboseMatch[2]);
    year  = verboseMatch[3] ? parseInt(verboseMatch[3]) : null;
  }

  if (!month) {
    const numericMatch = clean.match(/(\d{1,4})[\/\-\.](\d{1,2})(?:[\/\-\.](\d{1,4}))?/);
    if (numericMatch) {
      const a = parseInt(numericMatch[1]);
      const b = parseInt(numericMatch[2]);
      const c = numericMatch[3] ? parseInt(numericMatch[3]) : null;
      if      (a > 31)      { year = a; month = b; day = c ?? undefined; }
      else if (c && c > 31) { day = a; month = b; year = c; }
      else if (!c)          { day = a; month = b; year = null; }
      else                  { day = a; month = b; year = c < 100 ? 2000 + c : c; }
    }
  }

  if (!month || !day || month < 1 || month > 12 || day < 1 || day > 31) return null;

  const searchKey   = `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const displayDate = `${MONTH_NAMES[month]} ${day}${year ? ', ' + year : ''}`;

  let age: number | null = null;
  if (year) {
    const now = moment.tz(TIMEZONE);
    age = now.year() - year;
    if (now.month() + 1 < month || (now.month() + 1 === month && now.date() < day)) age--;
  }

  return { day, month, year, monthName: MONTH_NAMES[month], displayDate, searchKey, age };
}

// ── Message templates ─────────────────────────────────────────────────────────

function getBirthdayWishMessage(person: BirthdayDoc): string {
  const tag    = `@${person.userId.split('@')[0]}`;
  const wishes = [
    `🎉🎂 HAPPY BIRTHDAY ${tag}! 🎂🎉\n\nWishing you a day filled with happiness and a year filled with joy! 🎈✨\n\n🙏 May God keep you and bless every step you take this year.`,
    `🎊 Happy Birthday to our amazing friend ${tag}! 🎊\n\nMay your special day be surrounded with happiness, filled with laughter! 🎨🎁\n\n🙏 May the Lord crown this new age with good health and sound peace of mind.`,
    `🌟 It's ${tag}'s Birthday! 🌟\n\n🎂 Another year older, another year wiser, another year more awesome!\nMay all your dreams come true! ✨🎉\n\n💛 You are valued, you are loved, and you are exactly where you need to be.`,
    `🎈 BIRTHDAY ALERT! 🎈\n\nIt's ${tag}'s special day! 🎂\nLet's celebrate this wonderful person who brings joy to our group! 🎊🎉\n\n🙏 May your light keep shining and may God open doors that no one can shut for you.`,
    `🎵 Happy Birthday to you! 🎵\n🎵 Happy Birthday dear ${tag}! 🎵\n\n🎂 Hope your day is as special as you are! 🌟\n\n💛 Whatever this year brings, know that you won't walk it alone.`,
    `🎂 Happy Birthday ${tag}! 🎂\n\n🙏 May God's favour follow you everywhere this year. May He grant you strength where you are tired, wisdom where you are unsure, and joy that nothing can take away. 🎉✨`,
    `🥳 Today belongs to ${tag}! 🥳\n\nYou make this place better just by being in it. 🎈\n\n💛 Rest assured: the best chapters of your story are still ahead, and good things are already on their way to you. 🌟`,
    `🎁 Celebrating ${tag} today! 🎁\n\n🙏 May this new year bring you open doors, rich blessings and answered prayers. May every good desire of your heart be met in due season. 🎂✨`,
    `🌸 Happy Birthday ${tag}! 🌸\n\nYou have come this far by grace, and grace is not done with you yet. 💛\n\n🙏 May God protect your going out and your coming in this year. Enjoy your day to the fullest! 🎉🎂`,
    `🎊 HAPPY BIRTHDAY ${tag}! 🎊\n\nThank you for being part of this family. 🎈\n\n💛 Know that you are appreciated, you are enough, and your hard work will not go unrewarded.\n🙏 May God bless the works of your hands this year. 🎂`,
    `🌟 Another year of grace for ${tag}! 🌟\n\n🙏 May your health be strong, your home be peaceful, your finances overflow and your joy be complete. Whatever you are praying for, may it come to pass. 🎉✨`,
    `🎂 Cheers to ${tag}! 🎂\n\nLife gets sweeter with you in it. 🍰🎈\n\n💛 Don't worry about tomorrow. You are covered, you are guided and you are going to be just fine.\n🙏 Happy Birthday and God bless you! 🎊`,
  ];
  let msg = wishes[Math.floor(Math.random() * wishes.length)];
  if (person.birthday?.age != null) msg += `\n\n🎈 Celebrating ${person.birthday.age + 1} wonderful years! 🎈`;
  msg += `\n\n👏 From all of us at GIST HQ! 👏`;
  return msg;
}

function getReminderMessage(person: BirthdayDoc, daysUntil: number): string {
  const tag = `@${person.userId.split('@')[0]}`;
  let msg   = daysUntil === 1
    ? `🎂 *BIRTHDAY REMINDER* 🎂\n\n📅 Tomorrow is ${tag}'s birthday!\n\n🎁 Don't forget to wish them well! 🎉`
    : `🎂 *BIRTHDAY REMINDER* 🎂\n\n📅 ${tag}'s birthday is in *${daysUntil} days!*\n\n🗓️ Date: ${person.birthday.displayDate} 🎉`;
  if (person.birthday?.age != null) msg += `\n\n🎈 They'll be turning *${person.birthday.age + 1}*! 🎈`;
  return msg;
}

// ── Network helpers ───────────────────────────────────────────────────────────

async function safeSend(sock: any, jid: string, msgObj: any): Promise<boolean> {
  try {
    await sock.sendMessage(jid, msgObj);
    return true;
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] safeSend to ${jid.split('@')[0]} failed: ${e.message}`);
    return false;
  }
}

async function getGroupParticipants(sock: any, groupId: string): Promise<string[]> {
  try {
    const meta   = await sock.groupMetadata(groupId);
    if (!meta?.participants) return [];
    const botJid = sock.user.id.split(':')[0] + '@s.whatsapp.net';
    return meta.participants.map((p: any) => p.id).filter((id: string) => id !== botJid);
  } catch {
    return [];
  }
}

// ── Scheduler tasks ───────────────────────────────────────────────────────────

interface RunSummary {
  people:    number;   // birthdays in scope for this run
  attempted: number;   // destinations we tried to send to
  delivered: number;   // destinations that succeeded
  failed:    number;   // destinations that failed
  skipped:   number;   // people already fully handled earlier today
  notes:     string[]; // human-readable reasons / failures
}

const newSummary = (): RunSummary => ({ people: 0, attempted: 0, delivered: 0, failed: 0, skipped: 0, notes: [] });
const sleep      = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function isSockUsable(sock: any): boolean {
  if (!sock) return false;
  try {
    const ws = sock.ws;
    if (ws && (ws.isClosed === true || ws.isClosing === true)) return false;
  } catch {}
  return true;
}

function wishGroups(): string[] {
  return birthdaySettings.enableGroupReminders ? birthdaySettings.reminderGroups : [];
}
function hasWishDestinations(): boolean {
  return birthdaySettings.enablePrivateReminders || wishGroups().length > 0;
}
function hasReminderDestinations(): boolean {
  return birthdaySettings.enableGroupReminders && birthdaySettings.reminderGroups.length > 0;
}

// Sends an image if there is one; if the image send fails (dead/blocked URL), falls back to text
// so a bad photo link can never swallow the wish.
async function sendWish(sock: any, jid: string, text: string, imageUrl?: string, mentions?: string[]): Promise<boolean> {
  const extra = mentions ? { mentions } : {};
  if (imageUrl) {
    if (await safeSend(sock, jid, { image: { url: imageUrl }, caption: text, ...extra })) return true;
    printLog('warning', `[BIRTHDAY] Image send to ${jid.split('@')[0]} failed — falling back to text`);
  }
  return safeSend(sock, jid, { text, ...extra });
}

function getPrivateWishMessage(person: BirthdayDoc): string {
  const n = person.name;
  const wishes = [
    `🎉 *HAPPY BIRTHDAY ${n}!* 🎉\n\nToday is your special day! 🎂\n\nWishing you all the happiness in the world! ✨🎈\n\n🙏 May God bless you and keep you all the days of this new year.`,
    `🎂 *Happy Birthday ${n}!* 🎂\n\n🙏 May the Lord grant you good health, peace of mind and joy that lasts. May He open doors for you that no one can shut.\n\n💛 You are loved and valued more than you know.`,
    `🥳 *It's your day, ${n}!* 🥳\n\nThank you for being you. 🎈\n\n💛 Rest assured: you are covered, you are guided, and the best is still ahead of you.\n🙏 God bless you!`,
    `🌟 *Happy Birthday ${n}!* 🌟\n\n🙏 May this new age bring you answered prayers, divine favour and victory in everything you lay your hands on.\n\n🎁 Enjoy every moment of today! 🎉`,
    `🎊 *HAPPY BIRTHDAY ${n}!* 🎊\n\nYou have come this far by grace, and grace is not done with you yet. 💛\n\n🙏 May God protect you, provide for you and fill your year with laughter. 🎂✨`,
    `🌸 *Many happy returns, ${n}!* 🌸\n\n💛 Don't be anxious about anything this year. You are not alone, you are not forgotten, and your efforts will not be in vain.\n\n🙏 May God's peace guard your heart always. 🎈`,
  ];
  let msg = wishes[Math.floor(Math.random() * wishes.length)];
  if (person.birthday?.age != null) msg += `\n\n🎈 Celebrating ${person.birthday.age + 1} wonderful years! 🎈`;
  msg += `\n\n👏 From all of us at GIST HQ!`;
  return msg;
}

async function sendPrivateWish(sock: any, person: BirthdayDoc): Promise<boolean> {
  const text = getPrivateWishMessage(person);

  if (await sendWish(sock, person.userId, text, person.birthdayImageUrl)) return true;

  // @lid JIDs sometimes can't be messaged directly — retry via the stored phone number.
  if (person.phone) {
    const phoneJid = `${person.phone}@s.whatsapp.net`;
    if (phoneJid !== person.userId) return sendWish(sock, phoneJid, text, person.birthdayImageUrl);
  }
  return false;
}

async function runBirthdayWishes(sock: any, force = false): Promise<RunSummary> {
  const summary = newSummary();

  if (!force && !birthdaySettings.enableAutoWishes) {
    summary.notes.push('Auto wishes are turned off in settings.');
    return summary;
  }

  const todays = await getTodaysBirthdays();
  summary.people = todays.length;
  if (todays.length === 0) {
    summary.notes.push(`No birthdays today (${moment.tz(TIMEZONE).format('MMM D')}, ${TIMEZONE}).`);
    return summary;
  }
  if (!hasWishDestinations()) {
    summary.notes.push('No destinations: private wishes are off and no group is set for group wishes.');
    return summary;
  }

  const groups    = wishGroups();
  const privateOn = birthdaySettings.enablePrivateReminders;

  for (const person of todays) {
    try {
      const entry = force ? null : await getWishEntry(person.userId);
      if (entry && entry.complete !== false) {
        summary.skipped++;
        summary.notes.push(`${person.name}: already wished today (use force to resend).`);
        continue;
      }

      const delivered: string[] = [...(entry?.delivered || [])];
      const wanted:    string[] = [...(privateOn ? ['dm'] : []), ...groups];

      if (privateOn && !delivered.includes('dm')) {
        summary.attempted++;
        if (await sendPrivateWish(sock, person)) { delivered.push('dm'); summary.delivered++; }
        else { summary.failed++; summary.notes.push(`${person.name}: private wish failed.`); }
        await sleep(3000);
      }

      for (const groupId of groups) {
        if (delivered.includes(groupId)) continue;
        summary.attempted++;
        const participants = await getGroupParticipants(sock, groupId);
        const mentions     = [...new Set([person.userId, ...participants])];
        const ok = await sendWish(sock, groupId, getBirthdayWishMessage(person), person.birthdayImageUrl, mentions);
        if (ok) { delivered.push(groupId); summary.delivered++; }
        else { summary.failed++; summary.notes.push(`${person.name}: failed to send to group ${groupId.split('@')[0]}.`); }
        await sleep(5000);
      }

      // Only counts as "done" once EVERY destination got it; partial progress is saved so
      // retries only resend what's missing (no duplicates, no silent skips).
      if (delivered.length > 0) {
        await saveWishEntry(person.userId, person.name, delivered, wanted.every(d => delivered.includes(d)));
      }
      await sleep(8000);
    } catch (e: any) {
      summary.failed++;
      summary.notes.push(`${person.name}: ${e.message}`);
      printLog('error', `[BIRTHDAY] Error processing birthday for ${person.name}: ${e.message}`);
    }
  }
  return summary;
}

async function runBirthdayReminders(sock: any, daysAhead: number, force = false): Promise<RunSummary> {
  const summary = newSummary();

  if (!force && !birthdaySettings.enableReminders) {
    summary.notes.push('Reminders are turned off in settings.');
    return summary;
  }
  if (!force && !birthdaySettings.reminderDays.includes(daysAhead)) {
    summary.notes.push(`${daysAhead}-day reminders aren't in your reminder days [${birthdaySettings.reminderDays.join(', ')}].`);
    return summary;
  }

  const upcoming = await getUpcomingBirthdays(daysAhead);
  summary.people = upcoming.length;
  if (upcoming.length === 0) {
    const target = moment.tz(TIMEZONE).add(daysAhead, 'days').format('MMM D');
    summary.notes.push(`Nobody has a birthday exactly ${daysAhead} day(s) from today (${target}).`);
    return summary;
  }
  if (!hasReminderDestinations()) {
    summary.notes.push('No reminder groups are set (or group reminders are off) — nowhere to send. Use .birthday groups.');
    return summary;
  }

  const today  = moment.tz(TIMEZONE).format('YYYY-MM-DD');
  const groups = birthdaySettings.reminderGroups;

  for (const person of upcoming) {
    const reminderKey = `${today}-${person.userId}-${daysAhead}`;
    try {
      const entry = force ? null : await getReminderEntry(reminderKey);
      if (entry && entry.complete !== false) {
        summary.skipped++;
        summary.notes.push(`${person.name}: ${daysAhead}-day reminder already sent today (use force to resend).`);
        continue;
      }

      const delivered: string[] = [...(entry?.delivered || [])];
      const reminderMsg = getReminderMessage(person, daysAhead);

      for (const groupId of groups) {
        if (delivered.includes(groupId)) continue;
        summary.attempted++;
        const participants = await getGroupParticipants(sock, groupId);
        const mentions     = [...new Set([person.userId, ...participants])];
        if (await safeSend(sock, groupId, { text: reminderMsg, mentions })) {
          delivered.push(groupId);
          summary.delivered++;
        } else {
          summary.failed++;
          summary.notes.push(`${person.name}: failed to send to group ${groupId.split('@')[0]}.`);
        }
        await sleep(3000);
      }

      // Previously this was marked "sent" even when every send failed — that was the silent skip.
      if (delivered.length > 0) {
        await saveReminderEntry(reminderKey, person.userId, daysAhead, delivered, groups.every(g => delivered.includes(g)));
      }
    } catch (e: any) {
      summary.failed++;
      summary.notes.push(`${person.name}: ${e.message}`);
      printLog('error', `[BIRTHDAY] Error sending reminder for ${person.name}: ${e.message}`);
    }
  }
  return summary;
}

function formatForceResult(label: string, s: RunSummary): string {
  const notes = s.notes.length ? '\n\n' + s.notes.map(n => `• ${n}`).join('\n') : '';
  if (s.attempted === 0) {
    return `⚠️ *${label}: nothing was sent.*${notes || '\n\n• Nothing to do.'}`;
  }
  const head = s.failed === 0 ? '✅' : '⚠️';
  return `${head} *${label}:* delivered ${s.delivered}/${s.attempted} send(s) for ${s.people} birthday(s).${notes}`;
}

// ── Self-arming daily guard ────────────────────────────────────────────────────
//
// Dormant by default. A cheap check (every 15 min, plus at startup) asks "is anything
// still unsent today?". Only if so does it start ticking every minute; it disarms the
// moment everything is confirmed delivered (or retries are exhausted).
//
// Why every 15 min instead of once at 00:01: a single exact-minute cron was the one thing
// that could still be missed (restart, event-loop stall, cron timezone differences) and
// then nothing re-armed the guard until the next day.

function stopGuard(reason: string): void {
  if (guardInterval) {
    clearInterval(guardInterval);
    guardInterval = null;
    printLog('info', `[BIRTHDAY] Guard disarmed — ${reason}`);
  }
  guardDate = null;
}

interface PendingWork {
  wishes:    BirthdayDoc[];
  reminders: { days: number; people: BirthdayDoc[] }[];
}

// What is still unsent today, ignoring time-of-day. Tasks with no destination, or that have
// used up their retries, are not "pending" (otherwise the guard would tick forever).
async function computePending(): Promise<PendingWork> {
  const today   = moment.tz(TIMEZONE).format('YYYY-MM-DD');
  const pending: PendingWork = { wishes: [], reminders: [] };

  if (birthdaySettings.enableAutoWishes && hasWishDestinations()
      && (wishRetryCounts[`wishes_${today}`] || 0) < GUARD_MAX_RETRIES) {
    for (const p of await getTodaysBirthdays()) {
      if (!(await hasWishedToday(p.userId))) pending.wishes.push(p);
    }
  }

  if (birthdaySettings.enableReminders && hasReminderDestinations()) {
    for (const days of birthdaySettings.reminderDays) {
      if ((reminderRetryCounts[`reminder_${days}_${today}`] || 0) >= GUARD_MAX_RETRIES) continue;
      const people: BirthdayDoc[] = [];
      for (const p of await getUpcomingBirthdays(days)) {
        if (!(await hasReminderSent(`${today}-${p.userId}-${days}`))) people.push(p);
      }
      if (people.length > 0) pending.reminders.push({ days, people });
    }
  }
  return pending;
}

async function guardTick(): Promise<void> {
  if (guardTicking) return; // avoid overlapping ticks if a send is still in flight
  guardTicking = true;

  try {
    const today = moment.tz(TIMEZONE).format('YYYY-MM-DD');

    // Date rolled over while armed — stop; the next 15-min check re-evaluates the new day.
    if (guardDate !== today) {
      stopGuard('date rolled over');
      return;
    }

    const pending = await computePending();
    if (pending.wishes.length === 0 && pending.reminders.length === 0) {
      stopGuard(`all tasks for ${today} complete`);
      return;
    }

    // Disconnected / reconnecting: wait without burning a retry.
    const sock = currentSock;
    if (!isSockUsable(sock)) {
      printLog('warning', '[BIRTHDAY] Guard: connection not ready, waiting');
      return;
    }

    const currentTime = moment.tz(TIMEZONE).format('HH:mm');

    if (pending.wishes.length > 0 && currentTime >= birthdaySettings.wishTime) {
      const key = `wishes_${today}`;
      wishRetryCounts[key] = (wishRetryCounts[key] || 0) + 1;
      printLog('info', `[BIRTHDAY] Guard: ${pending.wishes.length} unsent wish(es), attempt ${wishRetryCounts[key]}/${GUARD_MAX_RETRIES}`);
      const s = await runBirthdayWishes(sock);
      if (s.failed > 0) printLog('warning', `[BIRTHDAY] Guard: wishes — ${s.failed} send(s) failed: ${s.notes.join(' | ')}`);
      if (wishRetryCounts[key] >= GUARD_MAX_RETRIES) printLog('warning', `[BIRTHDAY] Guard: giving up on wishes for ${today}`);
    }

    if (currentTime >= birthdaySettings.reminderTime) {
      for (const r of pending.reminders) {
        const key = `reminder_${r.days}_${today}`;
        reminderRetryCounts[key] = (reminderRetryCounts[key] || 0) + 1;
        printLog('info', `[BIRTHDAY] Guard: ${r.people.length} unsent ${r.days}-day reminder(s), attempt ${reminderRetryCounts[key]}/${GUARD_MAX_RETRIES}`);
        const s = await runBirthdayReminders(sock, r.days);
        if (s.failed > 0) printLog('warning', `[BIRTHDAY] Guard: ${r.days}-day reminders — ${s.failed} send(s) failed: ${s.notes.join(' | ')}`);
        if (reminderRetryCounts[key] >= GUARD_MAX_RETRIES) printLog('warning', `[BIRTHDAY] Guard: giving up on ${r.days}-day reminders for ${today}`);
      }
    }
  } catch (e: any) {
    printLog('error', `[BIRTHDAY] Guard tick error: ${e.message}`);
  } finally {
    guardTicking = false;
  }
}

async function armGuardIfNeeded(sock: any): Promise<void> {
  if (sock) currentSock = sock; // refresh first, so an already-armed guard also picks up a new socket
  if (!birthdaySettings.loaded) await loadSettings();

  const today = moment.tz(TIMEZONE).format('YYYY-MM-DD');
  if (guardInterval && guardDate === today) return; // already armed for today

  const pending = await computePending();
  if (pending.wishes.length === 0 && pending.reminders.length === 0) return; // nothing to do — stay dormant

  if (guardInterval) { clearInterval(guardInterval); guardInterval = null; } // stale interval from an earlier date

  guardDate = today;
  printLog('info', `[BIRTHDAY] Guard armed for ${today} — ${pending.wishes.length} wish(es) and ${pending.reminders.length} reminder group(s) pending`);

  guardInterval = setInterval(() => { void guardTick(); }, GUARD_TICK_MS);
  await guardTick(); // check immediately in case we armed at/after the scheduled time
}

// ── Schedules — managed by pluginLoader.start() ───────────────────────────────

export const schedules = [
  {
    // Cheap dormant check every 15 minutes (also hands us the loader's current socket).
    cron: '*/15 * * * *',
    handler: async (sock: any) => {
      await armGuardIfNeeded(sock);
    },
  },
  {
    cron: '0 2 * * 0',
    handler: async (_sock: any) => {
      await runCleanup();
    },
  },
];

// ── onLoad ────────────────────────────────────────────────────────────────────

async function onLoad(sock: any): Promise<void> {
  currentSock = sock;
  await loadSettings();
  await armGuardIfNeeded(sock);

  if (!busListenerRegistered) {
    busListenerRegistered = true;

    bus.on('attendance:birthday', async (payload: any) => {
      try {
        const { userId, name, birthdayData } = payload;
        if (!birthdayData?.displayDate) {
          printLog('warning', '[BIRTHDAY] Invalid birthday data received from attendance');
          return;
        }

        // Resolve phone number so it is stored alongside the birthday record
        let phone: string | undefined;
        if (!userId.includes('@lid')) {
          phone = userId.split('@')[0].split(':')[0];
        } else {
          const raw = userId.split('@')[0].split(':')[0];
          phone =
            sock.store?.contacts?.[userId]?.phone ||
            sock.store?.lidToPhone?.[raw] ||
            undefined;

          if (!phone) {
            try {
              const lidMapping = sock?.signalRepository?.lidMapping;
              const pnJid: string | null = lidMapping ? await lidMapping.getPNForLID(userId) : null;
              if (pnJid) {
                phone = pnJid.split('@')[0].split(':')[0];
                if (sock.store?.lidToPhone) sock.store.lidToPhone[raw] = phone;
              }
            } catch (_) {}
          }
        }

        const success = await saveBirthdayData(userId, name, birthdayData.displayDate, phone);
        if (success) {
          printLog('success', `[BIRTHDAY] 🎂 Auto-saved from attendance → ${name} (${birthdayData.displayDate})${phone ? ` [${phone}]` : ''}`);
        } else {
          printLog('warning', `[BIRTHDAY] Failed to save birthday from attendance for ${name}`);
        }
      } catch (err: any) {
        printLog('error', `[BIRTHDAY] Event handler error: ${err.message}`);
      }
    });

    printLog('info', '[BIRTHDAY] ✅ Now listening for attendance:birthday events');
  }

}

// ── Sub-command handlers ──────────────────────────────────────────────────────

async function showBirthdayMenu(sock: any, message: any, chatId: string, _channelInfo: any): Promise<void> {
  const adminGroupId = await getAdminGroupId();
  const isAdminHub   = chatId === adminGroupId;

  let menu =
    `🎂 *BIRTHDAY SYSTEM* 🎂\n\n` +
    `📅 *View Commands:*\n` +
    `• *.birthday today* — Today's birthdays\n` +
    `• *.birthday upcoming [days]* — Upcoming (default 7 days)\n` +
    `• *.birthday thismonth* — This month's birthdays\n` +
    `• *.birthday status* — System status\n` +
    `• *.mybirthday* — View your birthday info\n\n` +
    `👑 *Admin Commands:*\n` +
    `• *.birthday all* — View all recorded birthdays\n` +
    `• *.birthday settings* — View/change settings\n` +
    `• *.birthday groups* — Manage reminder groups\n` +
    `• *.birthday force wishes* — Force today's wishes\n` +
    `• *.birthday force reminders [days]* — Force reminders\n` +
    `• *.birthday test [@user]* — Test birthday wish\n\n`;

  if (isAdminHub) {
    menu +=
      `🔐 *Admin Hub (this group only):*\n` +
      `• *.birthday setphoto [number] [url]* — Attach birthday photo\n` +
      `• *.birthday removeimage [number]* — Remove photo\n` +
      `• *.birthday preview [number]* — Preview exact wish\n` +
      `• *.birthday listimages* — Photo status for all members\n\n`;
  }

  menu +=
    `🤖 *Auto Features:*\n` +
    `• Birthdays auto-saved from attendance forms\n` +
    `• Scheduled wishes at midnight (WAT)\n` +
    `• Advance reminders 7, 3 & 1 day(s) before\n\n` +
    `🌍 Timezone: Africa/Lagos (WAT)`;

  await sock.sendMessage(chatId, { text: menu }, { quoted: message });
}

async function handleMyBirthday(sock: any, message: any, senderId: string, chatId: string): Promise<void> {
  const data = await getBirthdayData(senderId);
  if (!data) {
    return sock.sendMessage(chatId, {
      text:
        `🎂 *No Birthday Recorded*\n\n` +
        `Your birthday hasn't been saved yet.\n\n` +
        `💡 It is saved automatically when you submit an attendance form with your D.O.B.`
    }, { quoted: message });
  }

  const b        = data.birthday;
  const now      = moment.tz(TIMEZONE);
  const nextBday = moment.tz({ year: now.year(), month: b.month - 1, date: b.day }, TIMEZONE);
  if (nextBday.isBefore(now, 'day')) nextBday.add(1, 'year');
  const daysUntil = nextBday.diff(now, 'days');

  let msg  = `🎂 *Your Birthday Information* 🎂\n\n`;
  msg     += `👤 Name: ${data.name}\n`;
  msg     += `📅 Birthday: ${b.displayDate}\n`;
  if (b.year)        msg += `📊 Year: ${b.year}\n`;
  if (b.age != null) msg += `🎈 Current Age: ${b.age} years old\n`;
  msg     += `💾 Last Updated: ${new Date(data.lastUpdated).toLocaleString('en-NG', { timeZone: TIMEZONE })}\n\n`;

  if      (daysUntil === 0) msg += `🎉 *IT'S YOUR BIRTHDAY TODAY!* 🎉\n🎊 *HAPPY BIRTHDAY!* 🎊`;
  else if (daysUntil === 1) msg += `🎂 *Your birthday is TOMORROW!* 🎂`;
  else if (daysUntil <= 7)  msg += `🗓 *Your birthday is in ${daysUntil} days!*`;
  else                      msg += `📅 Days until next birthday: *${daysUntil}*`;

  await sock.sendMessage(chatId, { text: msg }, { quoted: message });
}

async function handleToday(sock: any, message: any, chatId: string): Promise<void> {
  const list = await getTodaysBirthdays();
  if (list.length === 0) {
    return sock.sendMessage(chatId, {
      text: `🎂 *No birthdays today*\n\n📅 Check upcoming: *.birthday upcoming*`
    }, { quoted: message });
  }

  let msg = `🎉 *TODAY'S BIRTHDAYS* 🎉\n\n`;
  const mentions: string[] = [];
  list.forEach(p => {
    mentions.push(p.userId);
    msg += `🎂 @${p.userId.split('@')[0]}`;
    if (p.birthday.age != null) msg += ` *(Turning ${p.birthday.age + 1}!)*`;
    msg += '\n';
  });
  msg += `\n🎊 *Let's wish them a happy birthday!* 🎊`;
  await sock.sendMessage(chatId, { text: msg, mentions }, { quoted: message });
}

async function handleUpcoming(sock: any, message: any, chatId: string, args: string[]): Promise<void> {
  const days = args[0] ? parseInt(args[0]) : 7;
  if (isNaN(days) || days < 1 || days > 365) {
    return sock.sendMessage(chatId, { text: '⚠️ Please provide a valid number of days (1-365)' }, { quoted: message });
  }

  const birthdays = await getAllBirthdays();
  const now       = moment.tz(TIMEZONE);
  const upcoming: (BirthdayDoc & { daysUntil: number })[] = [];

  Object.values(birthdays).forEach(entry => {
    const b        = entry.birthday;
    const nextBday = moment.tz({ year: now.year(), month: b.month - 1, date: b.day }, TIMEZONE);
    if (nextBday.isBefore(now, 'day')) nextBday.add(1, 'year');
    const daysUntil = nextBday.diff(now, 'days');
    if (daysUntil >= 0 && daysUntil <= days) upcoming.push({ ...entry, daysUntil });
  });

  if (upcoming.length === 0) {
    return sock.sendMessage(chatId, { text: `📅 *No birthdays in the next ${days} days*` }, { quoted: message });
  }

  upcoming.sort((a, b) => a.daysUntil - b.daysUntil);

  let msg = `📅 *UPCOMING BIRTHDAYS (Next ${days} days)* 📅\n\n`;
  const mentions: string[] = [];

  upcoming.forEach(u => {
    mentions.push(u.userId);
    if      (u.daysUntil === 0) msg += `🎊 @${u.userId.split('@')[0]} — *TODAY!* 🎊\n`;
    else if (u.daysUntil === 1) msg += `🎂 @${u.userId.split('@')[0]} — Tomorrow\n`;
    else msg += `📌 @${u.userId.split('@')[0]} — in ${u.daysUntil} days (${u.birthday.monthName} ${u.birthday.day})\n`;
    if (u.birthday.age != null) {
      const age = u.daysUntil === 0 ? u.birthday.age : u.birthday.age + 1;
      msg += `   🎈 ${u.daysUntil === 0 ? 'Turned' : 'Turning'} ${age}\n`;
    }
  });

  await sock.sendMessage(chatId, { text: msg, mentions }, { quoted: message });
}

async function handleThisMonth(sock: any, message: any, chatId: string): Promise<void> {
  const now          = moment.tz(TIMEZONE);
  const currentMonth = now.month() + 1;
  const birthdays    = await getAllBirthdays();
  const list         = Object.values(birthdays)
    .filter(b => b.birthday.month === currentMonth)
    .sort((a, b) => a.birthday.day - b.birthday.day);
  const monthName = now.format('MMMM YYYY');

  if (list.length === 0) {
    return sock.sendMessage(chatId, { text: `📅 *No birthdays in ${monthName}*` }, { quoted: message });
  }

  let msg = `📅 *${monthName.toUpperCase()} BIRTHDAYS* 📅\n\n`;
  const mentions: string[] = [];
  list.forEach(p => {
    mentions.push(p.userId);
    msg += `🎂 @${p.userId.split('@')[0]} — ${p.birthday.monthName} ${p.birthday.day}`;
    if (p.birthday.age != null) msg += ` (${p.birthday.age} yrs)`;
    if      (p.birthday.day === now.date()) msg += ` 🎊 TODAY!`;
    else if (p.birthday.day <  now.date()) msg += ` ✅ Celebrated`;
    else msg += ` (${p.birthday.day - now.date()} days away)`;
    msg += '\n';
  });
  await sock.sendMessage(chatId, { text: msg, mentions }, { quoted: message });
}

async function handleAll(sock: any, message: any, chatId: string, senderId: string): Promise<void> {
  if (!await checkAdminAccess(sock, chatId, senderId)) {
    return sock.sendMessage(chatId, { text: '🚫 Only admins can view all birthdays.' }, { quoted: message });
  }

  const birthdays = await getAllBirthdays();
  const list      = Object.values(birthdays).sort((a, b) => {
    if (a.birthday.month !== b.birthday.month) return a.birthday.month - b.birthday.month;
    return a.birthday.day - b.birthday.day;
  });

  if (list.length === 0) {
    return sock.sendMessage(chatId, { text: `🎂 *No birthdays recorded yet*` }, { quoted: message });
  }

  let msg = `🎂 *ALL BIRTHDAYS* 🎂\n\n📊 Total: *${list.length} members*\n`;
  const mentions: string[] = [];
  let currentMonth: number | null = null;

  list.forEach(p => {
    mentions.push(p.userId);
    if (currentMonth !== p.birthday.month) {
      currentMonth = p.birthday.month;
      msg += `\n📅 *${p.birthday.monthName.toUpperCase()}*\n`;
    }
    msg += `🎂 @${p.userId.split('@')[0]} — ${p.birthday.day}`;
    if (p.birthday.age != null) msg += ` (${p.birthday.age} yrs)`;
    msg += '\n';
  });

  await sock.sendMessage(chatId, { text: msg, mentions }, { quoted: message });
}

async function handleBirthdayStatus(sock: any, message: any, chatId: string): Promise<void> {
  const allBdays = await getAllBirthdays();
  const now      = moment.tz(TIMEZONE);

  const todayKey      = `${String(now.month() + 1).padStart(2, '0')}-${String(now.date()).padStart(2, '0')}`;
  const todayCount    = Object.values(allBdays).filter(b => b.birthday?.searchKey === todayKey).length;
  const tomorrowCount = countBirthdaysExactDay(allBdays, 1);
  const next3Count    = countBirthdaysWithinDays(allBdays, 3);
  const next7Count    = countBirthdaysWithinDays(allBdays, 7);
  const withPhoto     = Object.values(allBdays).filter(b => b.birthdayImageUrl).length;
  const adminGroupId  = await getAdminGroupId();

  let msg  = `📊 *BIRTHDAY SYSTEM STATUS* 📊\n\n`;
  msg     += `⏰ Time (WAT): ${now.format('YYYY-MM-DD HH:mm:ss')}\n`;
  msg     += `🤖 Scheduler: ✅ Running\n\n`;
  msg     += `📊 *Registered:* ${Object.keys(allBdays).length}\n`;
  msg     += `• Today: ${todayCount}\n`;
  msg     += `• Tomorrow: ${tomorrowCount}\n`;
  msg     += `• Next 3 days: ${next3Count}\n`;
  msg     += `• Next 7 days: ${next7Count}\n`;
  msg     += `• With photo: ${withPhoto} 🖼️\n\n`;
  msg     += `⚙️ *Settings:*\n`;
  msg     += `• Auto Wishes: ${birthdaySettings.enableAutoWishes ? '✅' : '❌'} at ${birthdaySettings.wishTime}\n`;
  msg     += `• Reminders: ${birthdaySettings.enableReminders ? '✅' : '❌'} at ${birthdaySettings.reminderTime}\n`;
  msg     += `• Group Reminders: ${birthdaySettings.enableGroupReminders ? '✅' : '❌'}\n`;
  msg     += `• Private Wishes: ${birthdaySettings.enablePrivateReminders ? '✅' : '❌'}\n`;
  msg     += `• Reminder Days: ${birthdaySettings.reminderDays.join(', ')}\n`;
  msg     += `• Groups: ${birthdaySettings.reminderGroups.length}\n`;
  msg     += `• Admin Hub: ${adminGroupId ? `✅ ${adminGroupId.split('@')[0]}` : '❌ Not set'}`;

  await sock.sendMessage(chatId, { text: msg }, { quoted: message });
}

async function handleTest(sock: any, message: any, chatId: string, senderId: string, isGroup: boolean): Promise<void> {
  if (!await checkAdminAccess(sock, chatId, senderId)) {
    return sock.sendMessage(chatId, { text: '🚫 Only admins can test birthday wishes.' }, { quoted: message });
  }
  if (!isGroup) {
    return sock.sendMessage(chatId, { text: '⚠️ This command must be used in a group.' }, { quoted: message });
  }

  const mentionedJid = message.message?.extendedTextMessage?.contextInfo?.mentionedJid;
  let targetUserId   = message.key.participant || message.key.remoteJid;
  let targetName     = targetUserId.split('@')[0];

  if (mentionedJid?.length > 0) {
    targetUserId = mentionedJid[0];
    const data   = await getBirthdayData(targetUserId);
    targetName   = data ? data.name : targetUserId.split('@')[0];
  } else {
    const data = await getBirthdayData(targetUserId);
    if (data) targetName = data.name;
  }

  await sock.sendMessage(chatId, {
    text: `🧪 Testing birthday wish for *${targetName}*...\n\nSending in 3 seconds...`
  }, { quoted: message });
  await new Promise(r => setTimeout(r, 3000));

  const testPerson = {
    userId:   targetUserId,
    name:     targetName,
    birthday: { age: null, displayDate: moment.tz(TIMEZONE).format('MMMM DD') }
  } as any;

  const participants = await getGroupParticipants(sock, chatId);
  const mentions     = [...new Set([targetUserId, ...participants])];
  await safeSend(sock, chatId, {
    text: `🧪 *TEST MODE* 🧪\n\n${getBirthdayWishMessage(testPerson)}\n\n_This is a test. No actual birthday today._`,
    mentions
  });
}

async function handleForce(sock: any, message: any, chatId: string, senderId: string, args: string[]): Promise<void> {
  if (!await checkAdminAccess(sock, chatId, senderId)) {
    return sock.sendMessage(chatId, { text: '🚫 Only admins (or owner/sudo) can force birthday tasks.' }, { quoted: message });
  }

  if (!args[0]) {
    return sock.sendMessage(chatId, {
      text:
        `🔧 *FORCE COMMANDS*\n\n` +
        `• *wishes* — Force today's birthday wishes\n` +
        `• *reminders [days]* — Force reminders\n` +
        `• *cleanup* — Force cleanup\n\n` +
        `Usage: *.birthday force [command]*`
    }, { quoted: message });
  }

  const type  = args[0].toLowerCase();
  const today = moment.tz(TIMEZONE).format('YYYY-MM-DD');

  if (type === 'wishes') {
    await sock.sendMessage(chatId, { text: '🔧 Forcing birthday wishes...' }, { quoted: message });
    delete wishRetryCounts[`wishes_${today}`];
    const s = await runBirthdayWishes(sock, true);
    return sock.sendMessage(chatId, { text: formatForceResult('Wishes', s) }, { quoted: message });
  }
  if (type === 'reminders') {
    const days = args[1] ? parseInt(args[1]) : 7;
    if (isNaN(days)) return sock.sendMessage(chatId, { text: '❌ Invalid days parameter' }, { quoted: message });
    await sock.sendMessage(chatId, { text: `🔧 Forcing ${days}-day reminders...` }, { quoted: message });
    delete reminderRetryCounts[`reminder_${days}_${today}`];
    const s = await runBirthdayReminders(sock, days, true);
    return sock.sendMessage(chatId, { text: formatForceResult(`${days}-day reminders`, s) }, { quoted: message });
  }
  if (type === 'cleanup') {
    await sock.sendMessage(chatId, { text: '🔧 Running cleanup...' }, { quoted: message });
    await runCleanup();
    return sock.sendMessage(chatId, { text: '✅ Cleanup completed!' }, { quoted: message });
  }
  return sock.sendMessage(chatId, { text: `❓ Unknown force command: *${type}*` }, { quoted: message });
}

async function showSettingsMenu(sock: any, message: any, chatId: string): Promise<void> {
  const s   = birthdaySettings;
  let msg   = `⚙️ *BIRTHDAY SETTINGS* ⚙️\n\n`;
  msg      += `🔔 Reminders: ${s.enableReminders ? '✅ ON' : '❌ OFF'}\n`;
  msg      += `🎉 Auto Wishes: ${s.enableAutoWishes ? '✅ ON' : '❌ OFF'}\n`;
  msg      += `👥 Group Reminders: ${s.enableGroupReminders ? '✅ ON' : '❌ OFF'}\n`;
  msg      += `💬 Private Reminders: ${s.enablePrivateReminders ? '✅ ON' : '❌ OFF'}\n`;
  msg      += `⏰ Wish Time (WAT): ${s.wishTime}\n`;
  msg      += `🔔 Reminder Time (WAT): ${s.reminderTime}\n`;
  msg      += `📅 Reminder Days: ${s.reminderDays.join(', ')} days before\n`;
  msg      += `👥 Groups: ${s.reminderGroups.length}\n\n`;
  msg      += `🔧 *Change Settings:*\n`;
  msg      += `• *.birthday settings reminders on/off*\n`;
  msg      += `• *.birthday settings wishes on/off*\n`;
  msg      += `• *.birthday settings groupreminders on/off*\n`;
  msg      += `• *.birthday settings privatereminders on/off*\n`;
  msg      += `• *.birthday settings wishtime HH:MM*\n`;
  msg      += `• *.birthday settings remindertime HH:MM*\n`;
  msg      += `• *.birthday settings reminderdays 7,3,1*\n`;
  msg      += `• *.birthday settings reload*`;
  await sock.sendMessage(chatId, { text: msg }, { quoted: message });
}

async function handleSettingsCmd(sock: any, message: any, chatId: string, senderId: string, args: string[]): Promise<void> {
  if (!await checkAdminAccess(sock, chatId, senderId)) {
    return sock.sendMessage(chatId, { text: '🚫 Only admins (or owner/sudo) can modify birthday settings.' }, { quoted: message });
  }
  if (args.length === 0) return showSettingsMenu(sock, message, chatId);

  const setting = args[0].toLowerCase();
  const value   = args.slice(1).join(' ').trim();

  switch (setting) {
    case 'reminders':
      birthdaySettings.enableReminders = value === 'on';
      await saveSettings();
      return sock.sendMessage(chatId, { text: `✅ Reminders *${birthdaySettings.enableReminders ? 'enabled' : 'disabled'}*!` }, { quoted: message });
    case 'wishes':
      birthdaySettings.enableAutoWishes = value === 'on';
      await saveSettings();
      return sock.sendMessage(chatId, { text: `✅ Auto wishes *${birthdaySettings.enableAutoWishes ? 'enabled' : 'disabled'}*!` }, { quoted: message });
    case 'groupreminders':
      birthdaySettings.enableGroupReminders = value === 'on';
      await saveSettings();
      return sock.sendMessage(chatId, { text: `✅ Group reminders *${birthdaySettings.enableGroupReminders ? 'enabled' : 'disabled'}*!` }, { quoted: message });
    case 'privatereminders':
      birthdaySettings.enablePrivateReminders = value === 'on';
      await saveSettings();
      return sock.sendMessage(chatId, { text: `✅ Private reminders *${birthdaySettings.enablePrivateReminders ? 'enabled' : 'disabled'}*!` }, { quoted: message });
    case 'wishtime':
      if (!/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/.test(value)) {
        return sock.sendMessage(chatId, { text: '⚠️ Invalid time format. Use HH:MM' }, { quoted: message });
      }
      birthdaySettings.wishTime = value;
      await saveSettings();
      return sock.sendMessage(chatId, { text: `✅ Wish time set to *${value}*!` }, { quoted: message });
    case 'remindertime':
      if (!/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/.test(value)) {
        return sock.sendMessage(chatId, { text: '⚠️ Invalid time format. Use HH:MM' }, { quoted: message });
      }
      birthdaySettings.reminderTime = value;
      await saveSettings();
      return sock.sendMessage(chatId, { text: `✅ Reminder time set to *${value}*!` }, { quoted: message });
    case 'reminderdays': {
      const days = value.split(',').map(d => parseInt(d.trim())).filter(d => !isNaN(d) && d >= 1 && d <= 365);
      if (days.length === 0) {
        return sock.sendMessage(chatId, { text: '⚠️ Invalid days. Use comma-separated numbers, e.g. *7,3,1*' }, { quoted: message });
      }
      birthdaySettings.reminderDays = days.sort((a, b) => b - a);
      await saveSettings();
      return sock.sendMessage(chatId, { text: `✅ Reminder days set to *${days.join(', ')}*!` }, { quoted: message });
    }
    case 'reload':
      await loadSettings();
      return sock.sendMessage(chatId, { text: '✅ Birthday settings reloaded!' }, { quoted: message });
    default:
      return sock.sendMessage(chatId, { text: `❓ Unknown setting: *${setting}*` }, { quoted: message });
  }
}

async function showGroups(sock: any, message: any, chatId: string): Promise<void> {
  const groups = birthdaySettings.reminderGroups;
  let msg      = `👥 *BIRTHDAY REMINDER GROUPS* 👥\n\n`;
  if (groups.length === 0) msg += `📝 No groups configured.\n\n`;
  else {
    msg += `📊 Total: ${groups.length}\n\n`;
    groups.forEach((g, i) => { msg += `${i + 1}. ${g.split('@')[0]}\n`; });
    msg += '\n';
  }
  msg += `🔧 *Commands:*\n• *.birthday groups add* — Add current group\n• *.birthday groups remove [groupId]* — Remove\n• *.birthday groups clear* — Remove all`;
  await sock.sendMessage(chatId, { text: msg }, { quoted: message });
}

async function handleGroups(sock: any, message: any, chatId: string, senderId: string, isGroup: boolean, args: string[]): Promise<void> {
  if (!await checkAdminAccess(sock, chatId, senderId)) {
    return sock.sendMessage(chatId, { text: '🚫 Only admins (or owner/sudo) can manage birthday groups.' }, { quoted: message });
  }
  if (args.length === 0) return showGroups(sock, message, chatId);

  const action = args[0].toLowerCase();

  if (action === 'add') {
    if (!isGroup) return sock.sendMessage(chatId, { text: '⚠️ Run this command *inside the group* you want to add.' }, { quoted: message });
    if (birthdaySettings.reminderGroups.includes(chatId)) return sock.sendMessage(chatId, { text: '⚠️ This group is already added.' }, { quoted: message });
    birthdaySettings.reminderGroups.push(chatId);
    await saveSettings();
    return sock.sendMessage(chatId, { text: '✅ Group added for birthday reminders!' }, { quoted: message });
  }
  if (action === 'remove') {
    const groupArg = args[1];
    if (!groupArg) return sock.sendMessage(chatId, { text: '⚠️ Specify a group ID to remove.' }, { quoted: message });
    const idx = birthdaySettings.reminderGroups.findIndex(g => g.includes(groupArg));
    if (idx === -1) return sock.sendMessage(chatId, { text: `⚠️ Group not found: *${groupArg}*` }, { quoted: message });
    birthdaySettings.reminderGroups.splice(idx, 1);
    await saveSettings();
    return sock.sendMessage(chatId, { text: '✅ Group removed from birthday reminders!' }, { quoted: message });
  }
  if (action === 'clear') {
    const count = birthdaySettings.reminderGroups.length;
    if (count === 0) return sock.sendMessage(chatId, { text: '📝 No groups are currently configured.' }, { quoted: message });
    birthdaySettings.reminderGroups = [];
    await saveSettings();
    return sock.sendMessage(chatId, { text: `✅ Cleared all *${count}* group(s)!` }, { quoted: message });
  }
  return showGroups(sock, message, chatId);
}

// ── Admin Hub handlers (admin group only) ─────────────────────────────────────

async function handleSetAdminGroup(sock: any, message: any, chatId: string, senderId: string): Promise<void> {
  const isOwner = await isOwnerOrSudo(senderId, sock, chatId);
  if (!isOwner) {
    return sock.sendMessage(chatId, { text: '🚫 Only the bot owner can register the admin hub.' }, { quoted: message });
  }
  if (!chatId.endsWith('@g.us')) {
    return sock.sendMessage(chatId, { text: '⚠️ This command must be run inside a group.' }, { quoted: message });
  }
  await setAdminGroupId(chatId);
  return sock.sendMessage(chatId, {
    text:
      `✅ *Birthday Admin Hub registered!*\n\n` +
      `This group is now the private control centre for birthday photo management.\n\n` +
      `🔐 *Available here:*\n` +
      `• *.birthday setphoto [number] [url]*\n` +
      `• *.birthday removeimage [number]*\n` +
      `• *.birthday preview [number]*\n` +
      `• *.birthday listimages*`
  }, { quoted: message });
}

async function handleSetPhoto(sock: any, message: any, chatId: string, args: string[]): Promise<void> {
  // Silent rejection outside admin hub — no hint to other groups that this exists
  if (!await isFromAdminGroup(chatId)) return;

  if (args.length < 1) {
    return sock.sendMessage(chatId, {
      text:
        `⚠️ *Usage:*\n` +
        `*.birthday setphoto [number] [url]*\n\n` +
        `Or reply to a *.tourl* result:\n` +
        `*.birthday setphoto [number]*`
    }, { quoted: message });
  }

  const phone = args[0].replace(/\D/g, '');
  if (!phone || phone.length < 7) {
    return sock.sendMessage(chatId, {
      text: '⚠️ Please provide a valid phone number.\n\nExample: *.birthday setphoto 2348012345678 https://...*'
    }, { quoted: message });
  }

  // URL from inline arg, or extracted from a quoted .tourl reply
  let url: string | null = args[1] || null;

  if (!url) {
    const quotedText: string =
      message.message?.extendedTextMessage?.contextInfo?.quotedMessage?.conversation ||
      message.message?.extendedTextMessage?.contextInfo?.quotedMessage?.extendedTextMessage?.text ||
      '';
    const match = quotedText.match(/https:\/\/\S+/);
    if (match) url = match[0];
  }

  if (!url || !url.startsWith('https://')) {
    return sock.sendMessage(chatId, {
      text:
        '⚠️ No valid URL found.\n\n' +
        'Provide it directly: *.birthday setphoto [number] [url]*\n' +
        'Or reply to a *.tourl* result.'
    }, { quoted: message });
  }

  const person = await findByPhone(phone, sock);
  if (!person) {
    return sock.sendMessage(chatId, {
      text: `❌ No birthday record found for *${phone}*.\n\nMake sure they have submitted an attendance form first.`
    }, { quoted: message });
  }

  const success = await setPhoto(person.userId, url);
  if (success) {
    return sock.sendMessage(chatId, {
      text:
        `✅ Birthday photo saved for *${person.name}*!\n\n` +
        `🔗 ${url}\n\n` +
        `🎂 Their wish on *${person.birthday.displayDate}* will include this photo.\n\n` +
        `💡 Use *.birthday preview ${phone}* to see exactly how it will look.`
    }, { quoted: message });
  }
  return sock.sendMessage(chatId, { text: `❌ Failed to save photo for *${person.name}*.` }, { quoted: message });
}

async function handleRemoveImage(sock: any, message: any, chatId: string, args: string[]): Promise<void> {
  if (!await isFromAdminGroup(chatId)) return;

  if (!args[0]) {
    return sock.sendMessage(chatId, { text: '⚠️ Usage: *.birthday removeimage [number]*' }, { quoted: message });
  }

  const phone  = args[0].replace(/\D/g, '');
  const person = await findByPhone(phone, sock);
  if (!person) {
    return sock.sendMessage(chatId, { text: `❌ No birthday record found for *${phone}*.` }, { quoted: message });
  }
  if (!person.birthdayImageUrl) {
    return sock.sendMessage(chatId, { text: `⚠️ *${person.name}* doesn't have a photo set.` }, { quoted: message });
  }

  const success = await removePhoto(person.userId);
  if (success) {
    return sock.sendMessage(chatId, {
      text: `✅ Photo removed for *${person.name}*. Their wish will be text-only.`
    }, { quoted: message });
  }
  return sock.sendMessage(chatId, { text: `❌ Failed to remove photo for *${person.name}*.` }, { quoted: message });
}

async function handlePreview(sock: any, message: any, chatId: string, args: string[]): Promise<void> {
  if (!await isFromAdminGroup(chatId)) return;

  if (!args[0]) {
    return sock.sendMessage(chatId, { text: '⚠️ Usage: *.birthday preview [number]*' }, { quoted: message });
  }

  const phone  = args[0].replace(/\D/g, '');
  const person = await findByPhone(phone, sock);
  if (!person) {
    return sock.sendMessage(chatId, { text: `❌ No birthday record found for *${phone}*.` }, { quoted: message });
  }

  const wishText = getBirthdayWishMessage(person);

  // Metadata header
  await sock.sendMessage(chatId, {
    text:
      `🔍 *PREVIEW — ${person.name}*\n\n` +
      `📅 Birthday: ${person.birthday.displayDate}\n` +
      `🖼️ Photo: ${person.birthdayImageUrl ? '✅ Set' : '❌ Not set (will send as text)'}\n` +
      `${person.birthdayImageUrl ? `🔗 ${person.birthdayImageUrl}\n` : ''}` +
      `─────────────────`
  }, { quoted: message });

  await new Promise(r => setTimeout(r, 1000));

  // Actual wish preview
  if (person.birthdayImageUrl) {
    await sock.sendMessage(chatId, {
      image:   { url: person.birthdayImageUrl },
      caption: wishText
    });
  } else {
    await sock.sendMessage(chatId, { text: wishText });
  }
}

async function resolveDisplayPhone(person: BirthdayDoc, sock: any): Promise<string> {
  // 1. Use the phone stored directly on the record — fastest path, no async needed
  if (person.phone) return person.phone;

  const userId = person.userId;
  const raw    = userId.split('@')[0].split(':')[0];
  if (!userId.includes('@lid')) return raw;

  // 2. Check store contacts
  const stored = sock.store?.contacts?.[userId]?.phone;
  if (stored) return stored;

  // 3. Check runtime lidToPhone map (populated from group events)
  const fromMap = sock.store?.lidToPhone?.[raw];
  if (fromMap) return fromMap;

  // 4. Ask Baileys signal repository directly — works without cached mapping
  try {
    const lidMapping = sock?.signalRepository?.lidMapping;
    const pnJid: string | null = lidMapping ? await lidMapping.getPNForLID(userId) : null;
    if (pnJid) {
      const phone = pnJid.split('@')[0].split(':')[0];
      if (sock.store?.lidToPhone) sock.store.lidToPhone[raw] = phone;
      return phone;
    }
  } catch (_) {}

  return raw;
}

// ── Shared admin access check ─────────────────────────────────────────────────

async function checkAdminAccess(sock: any, chatId: string, senderId: string): Promise<boolean> {
  if (await isOwnerOrSudo(senderId, sock, chatId)) return true;
  if (chatId.endsWith('@g.us')) {
    try { const r = await isAdmin(sock, chatId, senderId); return r.isSenderAdmin; } catch {}
  }
  return false;
}

async function handleListImages(sock: any, message: any, chatId: string): Promise<void> {
  if (!await isFromAdminGroup(chatId)) return;

  const birthdays = await getAllBirthdays();
  const list      = Object.values(birthdays).sort((a, b) => {
    if (a.birthday.month !== b.birthday.month) return a.birthday.month - b.birthday.month;
    return a.birthday.day - b.birthday.day;
  });

  if (list.length === 0) {
    return sock.sendMessage(chatId, { text: '📋 No birthday records found.' }, { quoted: message });
  }

  const withPhoto    = list.filter(b => b.birthdayImageUrl);
  const withoutPhoto = list.filter(b => !b.birthdayImageUrl);

  let msg  = `🖼️ *BIRTHDAY PHOTO STATUS*\n\n`;
  msg     += `✅ Ready: ${withPhoto.length}\n`;
  msg     += `❌ Needs photo: ${withoutPhoto.length}\n`;
  msg     += `📊 Total: ${list.length}\n\n`;

  if (withPhoto.length > 0) {
    msg += `*✅ READY:*\n`;
    for (const p of withPhoto) {
      const display = await resolveDisplayPhone(p, sock);
      msg += `• ${p.name} — ${p.birthday.displayDate} _(${display})_\n`;
    }
    msg += '\n';
  }

  if (withoutPhoto.length > 0) {
    msg += `*❌ NEEDS PHOTO:*\n`;
    for (const p of withoutPhoto) {
      const display = await resolveDisplayPhone(p, sock);
      msg += `• ${p.name} — ${p.birthday.displayDate} _(${display})_\n`;
    }
  }

  await sock.sendMessage(chatId, { text: msg }, { quoted: message });
}

// ── Main command handler ──────────────────────────────────────────────────────

async function handleBirthdayCommand(sock: any, message: any, args: string[], context: any): Promise<void> {
  const chatId   = context.chatId || message.key.remoteJid;
  const senderId = message.key.participant || message.key.remoteJid;
  const isGroup  = chatId.endsWith('@g.us');

  currentSock = sock;
  if (!birthdaySettings.loaded) await loadSettings();

  const invokedCmd = (context.userMessage || '').trim().split(/\s+/)[0].replace(/^[.!#\/]/, '');
  if (['mybirthday', 'mybday'].includes(invokedCmd)) {
    return handleMyBirthday(sock, message, senderId, chatId);
  }

  if (args.length === 0) return showBirthdayMenu(sock, message, chatId, context.channelInfo || {});

  const sub     = args[0].toLowerCase();
  const subArgs = args.slice(1);

  switch (sub) {
    case 'today':          return handleToday(sock, message, chatId);
    case 'upcoming':       return handleUpcoming(sock, message, chatId, subArgs);
    case 'thismonth':      return handleThisMonth(sock, message, chatId);
    case 'status':         return handleBirthdayStatus(sock, message, chatId);
    case 'all':            return handleAll(sock, message, chatId, senderId);
    case 'test':           return handleTest(sock, message, chatId, senderId, isGroup);
    case 'settings':       return handleSettingsCmd(sock, message, chatId, senderId, subArgs);
    case 'groups':         return handleGroups(sock, message, chatId, senderId, isGroup, subArgs);
    case 'force':          return handleForce(sock, message, chatId, senderId, subArgs);
    case 'setadmingroup':  return handleSetAdminGroup(sock, message, chatId, senderId);
    case 'setphoto':       return handleSetPhoto(sock, message, chatId, subArgs);
    case 'removeimage':    return handleRemoveImage(sock, message, chatId, subArgs);
    case 'preview':        return handlePreview(sock, message, chatId, subArgs);
    case 'listimages':     return handleListImages(sock, message, chatId);
    case 'help':           return showBirthdayMenu(sock, message, chatId, context.channelInfo || {});
    default:
      return sock.sendMessage(chatId, {
        text: `❓ Unknown birthday command: *${sub}*\n\nUse *.birthday help* to see available commands.`
      }, { quoted: message });
  }
}

// ── Plugin export ─────────────────────────────────────────────────────────────

const birthdayPlugin = {
  command:     'birthday',
  aliases:     ['bday', 'birthdays', 'mybirthday', 'mybday'],
  description: 'Birthday system — auto wishes, reminders, photo management, and tracking',
  category:    'social',
  handler:     handleBirthdayCommand,
  onLoad,
  schedules,
  saveBirthdayData,
  getBirthdayData,
  getAllBirthdays,
  getTodaysBirthdays,
  getUpcomingBirthdays,
  parseDOB,
};

export default birthdayPlugin;

export {
  saveBirthdayData,
  getBirthdayData,
  getAllBirthdays,
  getTodaysBirthdays,
  getUpcomingBirthdays,
  parseDOB,
  onLoad,
};