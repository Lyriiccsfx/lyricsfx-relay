// lyriiccsFx Bot - runs INSIDE the LyricsFx relay server (server.js starts it when DISCORD_TOKEN is set).
// Everything from the old index.js is here (levels, tickets, applications, invite contest, welcome),
// plus (v12) the KEY system: a "Key Desteği" ticket gives a LyricsFx key for up to 5 Minecraft accounts.
//
// Saving: Render forgets files on every restart, so the bot saves its data (levels, invites, settings, keys)
// as a file in a PRIVATE Discord channel (BACKUP_CHANNEL_ID) and loads it back when it starts.
try { require('dotenv').config(); } catch (e) { /* no dotenv on the server: Render gives the settings itself */ }
const fs = require('fs');
const {
  Client,
  GatewayIntentBits,
  ActivityType,
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  PermissionFlagsBits,
  SlashCommandBuilder,
  MessageFlags,
  ModalBuilder,
  LabelBuilder,
  TextInputBuilder,
  TextInputStyle,
  AttachmentBuilder,
} = require('discord.js');

let KEYS = null;   // the relay's key functions (set in start())

// ---------- AYARLAR ----------
const WHITE = 0xFFFFFF;
const COOLDOWN = 60000; // dakikada 1 kez XP
const MEMBER_ROLE_NAME = 'Üye';
const STAFF_ROLE_NAMES = ['lyriiccs', 'Asistan', 'Destek']; // destek taleplerini görebilen ve kapatabilen roller

// Başvuru ayarları
const OWNER_ROLE_NAME = 'lyriiccs'; // başvuruları açıp kapatabilen, davet yarışmasını ayarlayabilen ve kapalıyken başvurabilen rol
const APPLICATION_STAFF_ROLE_NAMES = ['lyriiccs']; // başvuru kanallarını görebilen roller
const APPLICATION_ANSWER_TIME = 10 * 60 * 1000; // her soru için 10 dakika

// !!! SORULARINI BURAYA YAZ (6 soru). Tırnak içinde, her biri tek satır, sonunda virgül.
const APPLICATION_QUESTIONS = [
  'SORU 1: buraya birinci soruyu yaz',
  'SORU 2: buraya ikinci soruyu yaz',
  'SORU 3: buraya üçüncü soruyu yaz',
  'SORU 4: buraya dördüncü soruyu yaz',
  'SORU 5: buraya beşinci soruyu yaz',
  'SORU 6: buraya altıncı soruyu yaz',
];

const APPLICATIONS = {
  discord_staff: { label: 'Discord Yetkilisi' },
  staff: { label: 'Personel' },
};

const TICKET_TYPES = {
  genel: { label: 'Genel Destek', description: 'Genel sorular ve destek' },
  key: { label: 'Key Desteği', description: 'LyricsFx key al (5 hesaba kadar) veya key yardımı' },
  bug: { label: 'Hata Bildirimi', description: 'Bir hata (bug) bildir' },
  ortaklik: { label: 'Ortaklık', description: 'Ortaklık ve iş birliği başvuruları' },
  medya: { label: 'Medya Başvurusu', description: 'Medya rolü için başvur' },
};

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildInvites,
  ],
});

// ---------- VERİ (levels, invites, settings) ----------
// Hepsi tek dosyada saklanır: Discord'daki gizli yedek kanalında (BACKUP_CHANNEL_ID) veya yoksa bu klasörde.
const DATA_FILE = './levels.json';
const INVITE_FILE = './invites.json';
const SETTINGS_FILE = './settings.json';
const BACKUP_NAME = 'lyricsfx-data.json';
let data = {};
let inviteData = { members: {} };
let settings = { applicationsOpen: false }; // varsayılan: başvurular KAPALI
let dirty = false;
let inviteDirty = false;
let settingsDirty = false;
let loaded = false;          // veriler yüklenene kadar bot hiçbir şeye cevap vermez
let lastKeysVersion = -1;
let lastBackupMsgId = null;
let saving = false;

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};

function applyData(d) {
  data = d.levels && typeof d.levels === 'object' ? d.levels : {};
  inviteData = { members: {}, ...(d.invites && typeof d.invites === 'object' ? d.invites : {}) };
  settings = { applicationsOpen: false, ...(d.settings && typeof d.settings === 'object' ? d.settings : {}) };
  COMP.start = settings.comp?.start ?? null;
  COMP.end = settings.comp?.end ?? null;
  COMP.prizes = settings.comp?.prizes ?? [];
  if (KEYS && d.keys) KEYS.restore(d.keys);
}

function snapshot() {
  return { v: 1, savedAt: Date.now(), levels: data, invites: inviteData, settings, keys: KEYS ? KEYS.snapshot() : null };
}

// Yedek kanalındaki en yeni yedeği okur. Yedek yoksa: kanala atılmış eski levels.json / invites.json / settings.json dosyalarını alır.
async function loadAll() {
  const chId = process.env.BACKUP_CHANNEL_ID;
  if (!chId) {
    console.log('BACKUP_CHANNEL_ID yok: veriler bu klasördeki dosyalardan okunuyor (Render bunları her yeniden başlatmada siler!).');
    const local = readJson('./' + BACKUP_NAME, null);
    applyData(local || {
      levels: readJson(DATA_FILE, {}), invites: readJson(INVITE_FILE, {}), settings: readJson(SETTINGS_FILE, {}),
    });
    return;
  }
  const channel = await client.channels.fetch(chId).catch(() => null);
  if (!channel || !channel.isTextBased()) {
    console.log('Yedek kanalı bulunamadı! BACKUP_CHANNEL_ID değerini kontrol et. Veriler boş başlıyor.');
    applyData({});
    return;
  }
  const msgs = await channel.messages.fetch({ limit: 50 }).catch(() => null);
  const sorted = msgs ? [...msgs.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp) : [];
  const read = async (att) => { try { return await (await fetch(att.url)).json(); } catch { return null; } };

  // 1) botun kendi en yeni yedeği
  let backup = null;
  let backupTime = 0;
  for (const m of sorted) {
    if (m.author.id !== client.user.id) continue;
    const att = m.attachments.find((a) => a.name === BACKUP_NAME);
    if (!att) continue;
    const d = await read(att);
    if (!d) { console.log('Bir yedek okunamadı, bir önceki deneniyor.'); continue; }
    backup = d;
    backupTime = m.createdTimestamp;
    lastBackupMsgId = m.id;
    break;
  }

  // 2) senin attığın eski dosyalar (levels.json, invites.json, settings.json): yedekten YENİYSE onlar kullanılır.
  //    Not: Discord, bot etiketlenmeyen mesajlardaki dosyaları bota göstermez -> dosyaları atarken botu etiketle (@bot).
  const old = {};
  for (const m of sorted) {
    if (m.author.id === client.user.id || m.createdTimestamp <= backupTime) continue;
    for (const att of m.attachments.values()) {
      const key = att.name === 'levels.json' ? 'levels' : att.name === 'invites.json' ? 'invites' : att.name === 'settings.json' ? 'settings' : null;
      if (!key || old[key]) continue;
      const d = await read(att);
      if (d) old[key] = d;
    }
  }

  const merged = { ...(backup || {}), ...old };   // yedekteki key'ler her zaman korunur
  applyData(merged);
  if (Object.keys(old).length) {
    console.log('Eski dosyalar yüklendi: ' + Object.keys(old).join(', '));
    dirty = true;   // hemen yeni bir yedek yap
  } else if (backup) {
    console.log(`Yedek yüklendi (${new Date(backup.savedAt || backupTime).toLocaleString('tr-TR')}).`);
  } else {
    console.log('Yedek bulunamadı: veriler boş başlıyor. (Eski dosyaları yedek kanalına atarken botu etiketle: @bot)');
  }
}

// Değişen bir şey varsa yeni yedeği kanala atar ve eskisini siler.
async function saveAll(force) {
  const keysChanged = KEYS && KEYS.version() !== lastKeysVersion;
  if (!loaded || saving) return;
  if (!force && !dirty && !inviteDirty && !settingsDirty && !keysChanged) return;
  saving = true;
  const keysV = KEYS ? KEYS.version() : 0;
  const body = JSON.stringify(snapshot());
  dirty = inviteDirty = settingsDirty = false;
  try {
    const chId = process.env.BACKUP_CHANNEL_ID;
    if (!chId) {
      fs.writeFileSync('./' + BACKUP_NAME, body);
    } else {
      const channel = await client.channels.fetch(chId);
      const sent = await channel.send({
        content: `💾 Yedek · <t:${Math.floor(Date.now() / 1000)}:f> · bu mesajları silme`,
        files: [new AttachmentBuilder(Buffer.from(body, 'utf8'), { name: BACKUP_NAME })],
      });
      const old = lastBackupMsgId;
      lastBackupMsgId = sent.id;
      if (old) channel.messages.delete(old).catch(() => {});
    }
    lastKeysVersion = keysV;
  } catch (e) {
    console.log('Yedek kaydedilemedi:', e.message);
    dirty = true; // bir dahaki sefere tekrar dene
  } finally {
    saving = false;
  }
}
function saveSettings() {
  settingsDirty = true;
}

// Davet yarışması (tarihler ve ödüller /invite setup komutuyla ayarlanır)
const COMP = {
  title: 'lyriiccsFx Davet Yarışması',
  minAccountAgeDays: 14, // hesap en az kaç günlük olmalı
  start: null, // veriler yüklenince doldurulur (applyData)
  end: null,
  prizes: [],
};

const isOwner = (member) => member.roles.cache.some((r) => r.name === OWNER_ROLE_NAME);

// ---------- SEVİYE FONKSİYONLARI ----------
const xpNeeded = (lvl) => 5 * lvl * lvl + 50 * lvl + 100;

function levelFromXp(totalXp) {
  let xp = totalXp;
  let lvl = 0;
  while (xp >= xpNeeded(lvl)) {
    xp -= xpNeeded(lvl);
    lvl++;
  }
  return { lvl, current: xp, needed: xpNeeded(lvl) };
}

const LEVEL_ROLES = [
  { level: 1, name: 'Kömür' },
  { level: 5, name: 'Bakır' },
  { level: 10, name: 'Demir' },
  { level: 25, name: 'Altın' },
  { level: 50, name: 'Zümrüt' },
  { level: 75, name: 'Elmas' },
  { level: 100, name: 'Netherite' },
];

async function updateRoles(member, level) {
  const earned = LEVEL_ROLES.filter((r) => r.level <= level).pop();
  if (!earned) return;

  const guildRoles = member.guild.roles.cache;
  const role = guildRoles.find((r) => r.name === earned.name);
  if (!role) return console.log(`Rol bulunamadı: ${earned.name}`);

  const oldRoles = LEVEL_ROLES
    .map((r) => guildRoles.find((x) => x.name === r.name))
    .filter((r) => r && r.id !== role.id && member.roles.cache.has(r.id));
  if (oldRoles.length) await member.roles.remove(oldRoles).catch(console.error);

  if (!member.roles.cache.has(role.id)) await member.roles.add(role).catch(console.error);
}

// ---------- DAVET TAKİBİ ----------
const inviteCache = new Map(); // sunucuId -> Map(davetKodu -> { uses, maxUses, inviterId })
const toCacheEntry = (i) => ({
  uses: i.uses ?? 0,
  maxUses: i.maxUses ?? 0,
  inviterId: i.inviter?.id ?? null,
});

async function cacheInvites(guild) {
  try {
    const invites = await guild.invites.fetch();
    inviteCache.set(guild.id, new Map(invites.map((i) => [i.code, toCacheEntry(i)])));
  } catch (err) {
    console.log(`Davetler okunamadı (${guild.name}): ${err.message}. Botun "Sunucuyu Yönet" izni var mı?`);
  }
}

// Kim hangi davetle girdi? Eski sayıları yeni sayılarla karşılaştırır.
async function detectInviter(member) {
  const guild = member.guild;
  const old = inviteCache.get(guild.id) || new Map();

  let fresh;
  try {
    fresh = await guild.invites.fetch();
  } catch {
    return null;
  }

  let inviterId = null;
  let found = false;

  for (const inv of fresh.values()) {
    const prev = old.get(inv.code);
    if ((inv.uses ?? 0) > (prev ? prev.uses : 0)) {
      inviterId = inv.inviter?.id ?? null;
      found = true;
      break;
    }
  }

  // son kullanımda silinen (kullanım limiti dolan) davetler
  if (!found) {
    for (const [code, prev] of old) {
      if (!fresh.has(code) && prev.maxUses > 0 && prev.uses + 1 >= prev.maxUses) {
        inviterId = prev.inviterId;
        break;
      }
    }
  }

  inviteCache.set(guild.id, new Map(fresh.map((i) => [i.code, toCacheEntry(i)])));
  return inviterId;
}

let inviteQueue = Promise.resolve(); // aynı anda girenler sırayla işlensin

async function trackJoin(member) {
  const inviterId = await detectInviter(member); // her zaman çalışmalı ki sayılar güncel kalsın

  const now = Date.now();
  if (!COMP.start || !COMP.end) return; // yarışma ayarlanmamış
  if (now < COMP.start || now > COMP.end) return; // yarışma dışında kayıt tutma

  const existing = inviteData.members[member.id];
  if (existing) {
    // aynı kişi çıkıp tekrar girdi: ilk davet edene yazılı kalır, tekrar sayılmaz
    existing.left = false;
    inviteDirty = true;
    return;
  }

  if (!inviterId || inviterId === member.id) return; // davet eden bulunamadı veya kendini davet etti

  const accountAgeDays = (now - member.user.createdTimestamp) / 86400000;
  inviteData.members[member.id] = {
    inviterId,
    real: accountAgeDays >= COMP.minAccountAgeDays,
    left: false,
    joinedAt: now,
  };
  inviteDirty = true;
}

function inviterStats() {
  const stats = {};
  for (const m of Object.values(inviteData.members)) {
    const s = stats[m.inviterId] || (stats[m.inviterId] = { stay: 0, left: 0, fake: 0 });
    if (!m.real) s.fake++;
    else if (m.left) s.left++;
    else s.stay++;
  }
  return stats;
}

function getRanking() {
  return Object.entries(inviterStats())
    .filter(([, s]) => s.stay + s.left + s.fake > 0)
    .sort((a, b) => b[1].stay - a[1].stay || a[1].left - b[1].left);
}

const unix = (ms) => Math.floor(ms / 1000);
const MEDALS = ['🥇', '🥈', '🥉'];

// "GG.AA.YYYY" veya "GG.AA.YYYY SS:DD" yazısını Türkiye saatine göre tarihe çevirir
function parseTrDate(text, isEnd) {
  const m = text.trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (!m) return null;

  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  const hour = m[4] !== undefined ? Number(m[4]) : isEnd ? 23 : 0;
  const minute = m[5] !== undefined ? Number(m[5]) : isEnd ? 59 : 0;

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59
  ) {
    return null;
  }

  const pad = (n) => String(n).padStart(2, '0');
  return new Date(`${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00+03:00`).getTime();
}

async function handleInviteSetup(interaction) {
  if (!isOwner(interaction.member)) {
    return interaction.reply({
      content: `Bu komutu sadece ${OWNER_ROLE_NAME} rolü kullanabilir.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  const start = parseTrDate(interaction.options.getString('start'), false);
  const end = parseTrDate(interaction.options.getString('end'), true);

  if (start === null || end === null) {
    return interaction.reply({
      content: 'Tarih formatı yanlış. Şöyle yaz: `01.12.2026` veya `01.12.2026 18:00` (Türkiye saati).',
      flags: MessageFlags.Ephemeral,
    });
  }
  if (end <= start) {
    return interaction.reply({ content: 'Bitiş tarihi başlangıç tarihinden sonra olmalı.', flags: MessageFlags.Ephemeral });
  }
  if (end <= Date.now()) {
    return interaction.reply({ content: 'Bitiş tarihi geçmişte olamaz.', flags: MessageFlags.Ephemeral });
  }

  const prizes = ['prize1', 'prize2', 'prize3']
    .map((name) => interaction.options.getString(name))
    .filter(Boolean);

  COMP.start = start;
  COMP.end = end;
  COMP.prizes = prizes;
  settings.comp = { start, end, prizes };
  saveSettings();

  let resetText = '';
  if (interaction.options.getBoolean('reset')) {
    inviteData.members = {};
    inviteDirty = true;
    resetText = '\n🧹 Eski davet verileri silindi.';
  }

  const prizeText = prizes.length
    ? prizes.map((p, i) => `${MEDALS[i]} ${p}`).join(' · ')
    : 'Ödül girilmedi';

  await interaction.reply({
    content:
      '✅ Davet yarışması ayarlandı.\n' +
      `Başlangıç: <t:${unix(start)}:f>\n` +
      `Bitiş: <t:${unix(end)}:f> (<t:${unix(end)}:R>)\n` +
      `Ödüller: ${prizeText}${resetText}`,
    flags: MessageFlags.Ephemeral,
  });
}

async function handleInviteLeaderboard(interaction) {
  if (!COMP.start || !COMP.end) {
    return interaction.reply({
      content: 'Davet yarışması henüz ayarlanmadı. Yetkililer `/invite setup` komutuyla başlatabilir.',
      flags: MessageFlags.Ephemeral,
    });
  }

  await interaction.deferReply();

  const ranked = getRanking().slice(0, 10);
  const lines = [];
  for (let i = 0; i < ranked.length; i++) {
    const [id, s] = ranked[i];
    const m = await interaction.guild.members.fetch(id).catch(() => null);
    const name = m ? m.displayName : 'Ayrılmış üye';
    const prize = COMP.prizes[i] ? ` · ${COMP.prizes[i]}` : '';
    lines.push(`${MEDALS[i] || `**${i + 1}.**`} **${name}** · **${s.stay}** gerçek · ${s.left} ayrıldı${prize}`);
  }

  const now = Date.now();
  let status;
  if (now < COMP.start) status = `Yarışma <t:${unix(COMP.start)}:R> başlıyor.`;
  else if (now > COMP.end) status = 'Yarışma sona erdi.';
  else status = `Bitiş: <t:${unix(COMP.end)}:R>`;

  const prizeLine = COMP.prizes.map((p, i) => `${MEDALS[i] || `${i + 1}.`} ${p}`).join(' · ');

  const embed = new EmbedBuilder()
    .setColor(WHITE)
    .setTitle(`🌙 ${COMP.title}`)
    .setDescription(
      [
        `Başlangıç: <t:${unix(COMP.start)}:D>`,
        `Bitiş: <t:${unix(COMP.end)}:f>`,
        prizeLine,
        '',
        lines.length ? lines.join('\n') : 'Henüz kimse üye davet etmedi.',
        '',
        status,
      ].join('\n'),
    )
    .setFooter({
      text: `Sadece gerçek üyeler sayılır: hesabı ${COMP.minAccountAgeDays}+ günlük olanlar ve sunucuda kalanlar. Kendi davet linkini kullan. /invite stats`,
    });

  await interaction.editReply({ embeds: [embed] });
}

async function handleInviteStats(interaction) {
  const s = inviterStats()[interaction.user.id] || { stay: 0, left: 0, fake: 0 };
  const position = getRanking().findIndex(([id]) => id === interaction.user.id) + 1;

  const embed = new EmbedBuilder()
    .setColor(WHITE)
    .setTitle(`${interaction.user.username} - Davet İstatistikleri`)
    .setThumbnail(interaction.user.displayAvatarURL())
    .addFields(
      { name: 'Gerçek (kalan)', value: `${s.stay}`, inline: true },
      { name: 'Ayrılan', value: `${s.left}`, inline: true },
      { name: `Sayılmayan (hesap ${COMP.minAccountAgeDays} günden yeni)`, value: `${s.fake}`, inline: true },
      { name: 'Sıralama', value: position ? `#${position}` : 'Sıralamada yok', inline: true },
    )
    .setFooter({ text: 'lyriiccsFx • Davet Yarışması' });

  await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}


// ---------- KEY SİSTEMİ (v12) ----------
// "Key Desteği" talebinde: kullanıcı forma oyundaki adını ve yan hesaplarını yazar, onaylar, key'i alır.
// Key SADECE yazılan hesaplarda çalışır (1 ana + en fazla 4 yan hesap = 5).
const KEY_TICKET = 'key';
const KEY_AUTO_CLOSE = 10 * 60 * 1000;   // key verildikten 10 dakika sonra talep kapanır
const pendingKeys = new Map();           // kullanıcıId -> { names, channelId }
const keysOn = () => !!KEYS && KEYS.enabled();
const unixS = (ms) => Math.floor(ms / 1000);

function accountLines(v) {
  const used = new Map((v.accounts || []).map((a) => [a.name.toLowerCase(), a]));
  const names = v.names && v.names.length ? v.names : (v.accounts || []).map((a) => a.name);
  if (!names.length) return 'Henüz hiçbir hesapta kullanılmadı.';
  return names
    .map((n, i) => {
      const a = used.get(n.toLowerCase());
      const state = !a ? '⚪ henüz girmedi' : a.online ? '🟢 şu an oyunda' : `⚫ son giriş <t:${unixS(a.at)}:R>`;
      return `${i === 0 ? '👑' : '•'} \`${n}\` · ${state}`;
    })
    .join('\n');
}

function keyInfoEmbed(v, title) {
  const state = v.deleted ? '🗑️ Silindi' : v.revoked ? '⛔ Kapalı' : '✅ Açık';
  return new EmbedBuilder()
    .setColor(WHITE)
    .setTitle(title || '🔑 Key Bilgisi')
    .addFields(
      { name: 'Key', value: '```' + v.key + '```' },
      { name: 'Durum', value: state, inline: true },
      { name: 'Discord', value: v.discordId ? `<@${v.discordId}>` : (v.discordTag || 'Oyundan üretildi'), inline: true },
      { name: 'Oluşturulma', value: v.made ? `<t:${unixS(v.made)}:D>` : '?', inline: true },
      { name: `Hesaplar (${(v.names || []).length || (v.accounts || []).length}/${KEY_MAX_TEXT()})`, value: accountLines(v) },
    )
    .setFooter({ text: 'lyriiccsFx • Key Sistemi' });
}
const KEY_MAX_TEXT = () => (KEYS ? KEYS.maxAccounts : 5);

function keyLog(text, v) {
  const id = process.env.KEY_LOG_CHANNEL_ID;
  if (!id) return;
  client.channels.fetch(id).then((ch) => ch.send({ content: text, embeds: v ? [keyInfoEmbed(v)] : [] })).catch(() => {});
}

const formButton = (uid, label) =>
  new ButtonBuilder().setCustomId(`keyform:${uid}`).setLabel(label).setEmoji('📝').setStyle(ButtonStyle.Primary);

// Key talebi açılınca kanala gönderilen ilk mesaj
async function sendKeyIntro(channel, user, closeButton) {
  const rows = [];
  let embed;
  if (!keysOn()) {
    embed = new EmbedBuilder().setColor(WHITE).setTitle('Key Desteği')
      .setDescription(`Merhaba ${user}! Otomatik key sistemi şu an kapalı. Bir yetkili en kısa sürede yardımcı olacak.`);
    rows.push(new ActionRowBuilder().addComponents(closeButton));
  } else {
    const have = KEYS.byDiscord(user.id);
    if (have && have.revoked) {
      embed = keyInfoEmbed(have, '⛔ Key\'in kapatılmış')
        .setDescription(`${user}, key'in bir yetkili tarafından kapatılmış. Nedenini öğrenmek için buraya yazabilirsin.`);
      rows.push(new ActionRowBuilder().addComponents(closeButton));
    } else if (have) {
      embed = keyInfoEmbed(have, '🔑 Zaten bir key\'in var')
        .setDescription(`${user}, senin bir key'in zaten var. Hesaplarını değiştirmek istersen aşağıdaki butona bas.`);
      rows.push(new ActionRowBuilder().addComponents(formButton(user.id, 'Hesapları Değiştir'), closeButton));
    } else {
      embed = new EmbedBuilder()
        .setColor(WHITE)
        .setTitle('🔑 LyricsFx Key Al')
        .setDescription(
          [
            `Merhaba ${user}! Key almak için aşağıdaki **Bilgileri Gir** butonuna bas. Sana 2 şey soracağım:`,
            '',
            '**1.** Oyundaki (Minecraft) adın',
            `**2.** Yan hesaplarının adları (en fazla **${KEY_MAX_TEXT() - 1}**, yoksa boş bırak)`,
            '',
            `Key'in **sadece yazdığın hesaplarda** çalışır (toplam en fazla **${KEY_MAX_TEXT()}** hesap).`,
          ].join('\n'),
        )
        .setFooter({ text: 'lyriiccsFx • Key Sistemi' });
      rows.push(new ActionRowBuilder().addComponents(formButton(user.id, 'Bilgileri Gir'), closeButton));
    }
  }
  await channel.send({ content: `${user}`, embeds: [embed], components: rows });
}

// Forma tıklayınca açılan pencere
async function openKeyForm(interaction, uid) {
  if (interaction.user.id !== uid) {
    return interaction.reply({ content: 'Bu buton sana ait değil.', flags: MessageFlags.Ephemeral });
  }
  if (!keysOn()) return interaction.reply({ content: 'Key sistemi şu an kapalı.', flags: MessageFlags.Ephemeral });
  const have = KEYS.byDiscord(uid);
  if (have && have.revoked) return interaction.reply({ content: 'Key\'in kapatılmış. Bir yetkiliyle konuş.', flags: MessageFlags.Ephemeral });
  const old = pendingKeys.get(uid)?.names || (have ? have.names : []);
  const main = new TextInputBuilder()
    .setCustomId('main')
    .setPlaceholder('Örnek: Lyriiccs')
    .setStyle(TextInputStyle.Short)
    .setMinLength(3)
    .setMaxLength(16)
    .setRequired(true);
  const alts = new TextInputBuilder()
    .setCustomId('alts')
    .setPlaceholder('Örnek: Hesap2, Hesap3')
    .setStyle(TextInputStyle.Paragraph)
    .setMaxLength(100)
    .setRequired(false);
  if (old[0]) main.setValue(old[0]);
  if (old.length > 1) alts.setValue(old.slice(1).join(', '));
  const modal = new ModalBuilder()
    .setCustomId(`keymodal:${uid}`)
    .setTitle('LyricsFx Key')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('1. Oyundaki adın (ana hesap)')
        .setDescription('Minecraft\'ta girdiğin ad, büyük/küçük harf fark etmez.')
        .setTextInputComponent(main),
      new LabelBuilder()
        .setLabel(`2. Yan hesapların (en fazla ${KEY_MAX_TEXT() - 1})`)
        .setDescription('Virgülle ayır. Yan hesabın yoksa boş bırak.')
        .setTextInputComponent(alts),
    );
  await interaction.showModal(modal);
}

// Form gönderilince: adları kontrol et, onay iste
async function handleKeyForm(interaction, uid) {
  if (interaction.user.id !== uid) return interaction.reply({ content: 'Bu form sana ait değil.', flags: MessageFlags.Ephemeral });
  const fail = (text) => interaction.reply({ content: `❌ ${text}\nButona tekrar basıp düzeltebilirsin.`, flags: MessageFlags.Ephemeral });

  const main = interaction.fields.getTextInputValue('main').trim();
  const rawAlts = (interaction.fields.getTextInputValue('alts') || '').trim();
  if (!KEYS.isMcName(main)) return fail(`\`${main}\` geçerli bir Minecraft adı değil (3-16 harf, sadece A-Z, 0-9 ve _).`);

  let alts = /^(yok|-|none|no)$/i.test(rawAlts) ? [] : rawAlts.split(/[\s,;]+/).filter(Boolean);
  const bad = alts.filter((n) => !KEYS.isMcName(n));
  if (bad.length) return fail(`Bu adlar geçersiz: ${bad.map((n) => `\`${n}\``).join(', ')} (3-16 harf, sadece A-Z, 0-9 ve _).`);
  const seen = new Set([main.toLowerCase()]);
  alts = alts.filter((n) => !seen.has(n.toLowerCase()) && seen.add(n.toLowerCase()));
  if (alts.length > KEY_MAX_TEXT() - 1) return fail(`En fazla **${KEY_MAX_TEXT() - 1}** yan hesap yazabilirsin (sen ${alts.length} yazdın).`);

  const names = [main, ...alts];
  const taken = names.filter((n) => {
    const v = KEYS.byName(n);
    return v && v.discordId !== uid;
  });
  if (taken.length) return fail(`Bu hesaplar başka birinin key'inde kayıtlı: ${taken.map((n) => `\`${n}\``).join(', ')}. Yanlışlık varsa bir yetkiliye yaz.`);

  pendingKeys.set(uid, { names, channelId: interaction.channelId });
  const embed = new EmbedBuilder()
    .setColor(WHITE)
    .setTitle('Bilgiler doğru mu?')
    .setDescription(
      [
        `👑 Ana hesap: \`${main}\``,
        `• Yan hesaplar: ${alts.length ? alts.map((n) => `\`${n}\``).join(', ') : 'yok'}`,
        '',
        `Key'in bu **${names.length}** hesapta çalışacak. Doğruysa **Onayla**'ya bas.`,
      ].join('\n'),
    )
    .setFooter({ text: 'lyriiccsFx • Key Sistemi' });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`keyok:${uid}`).setLabel('Onayla').setEmoji('✅').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`keyform:${uid}`).setLabel('Düzelt').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
  );
  await interaction.reply({ embeds: [embed], components: [row] });
}

// Onayla: key'i ver (veya var olan key'in hesaplarını değiştir)
async function handleKeyConfirm(interaction, uid) {
  if (interaction.user.id !== uid) return interaction.reply({ content: 'Bu buton sana ait değil.', flags: MessageFlags.Ephemeral });
  const p = pendingKeys.get(uid);
  if (!p) return interaction.reply({ content: 'Önce **Bilgileri Gir** butonuyla formu doldur.', flags: MessageFlags.Ephemeral });
  pendingKeys.delete(uid);
  await interaction.update({ components: [] });

  // gönderilene kadar başka biri bu adları almış olabilir: tekrar kontrol
  const taken = p.names.filter((n) => {
    const v = KEYS.byName(n);
    return v && v.discordId !== uid;
  });
  if (taken.length) {
    return interaction.followUp(`❌ Bu hesaplar başka birinin key'inde kayıtlı: ${taken.map((n) => `\`${n}\``).join(', ')}. Butona tekrar basıp düzelt.`);
  }

  const have = KEYS.byDiscord(uid);
  let v;
  let changed = false;
  if (have && !have.revoked) {
    v = KEYS.setNames(have.key, p.names);
    changed = true;
  } else if (have && have.revoked) {
    return interaction.followUp('⛔ Key\'in kapatılmış, yeni key verilemiyor. Bir yetkili yardımcı olacak.');
  } else {
    try {
      v = KEYS.create({ discordId: uid, discordTag: interaction.user.tag || interaction.user.username, names: p.names });
    } catch (e) {
      console.log('Key yapılamadı:', e.message);
      return interaction.followUp('❌ Key şu an yapılamadı (sunucuda KEY_SECRET ayarlı mı?). Bir yetkili yardımcı olacak.');
    }
  }
  if (!v) return interaction.followUp('❌ Bir şeyler ters gitti. Bir yetkiliye haber ver.');

  const embed = keyInfoEmbed(v, changed ? '🔁 Hesapların güncellendi' : '🔑 Key\'in hazır!').setDescription(
    [
      changed ? 'Key\'in aynı kaldı, sadece hesapların değişti.' : 'Bu key **sadece aşağıdaki hesaplarda** çalışır. Kimseyle paylaşma!',
      '',
      '**Nasıl kullanılır?**',
      '1. Minecraft\'ı LyricsFx ile aç.',
      '2. Key ekranı açılınca key\'i yapıştır (**Ctrl+V**).',
      '3. **Devam**\'a bas. Hepsi bu!',
    ].join('\n'),
  );
  await interaction.followUp({ embeds: [embed] });
  interaction.user.send({ embeds: [embed] }).catch(() => {});   // DM kapalıysa sorun değil
  keyLog(changed ? `🔁 ${interaction.user} key hesaplarını değiştirdi.` : `🔑 ${interaction.user} yeni key aldı.`, v);
  saveAll(true);

  // talep 10 dakika sonra kendiliğinden kapanır
  const ch = interaction.channel;
  if (ch && (ch.topic || '').startsWith('ticket:') && (ch.topic || '').endsWith(':' + KEY_TICKET)) {
    await ch.send(`Bu talep <t:${unixS(Date.now() + KEY_AUTO_CLOSE)}:R> kendiliğinden kapanacak. Key'in DM'ine de gönderildi.`).catch(() => {});
    setTimeout(() => ch.delete().catch(() => {}), KEY_AUTO_CLOSE);
  }
}

// /key komutu (sadece lyriiccs rolü): bir key'i bul, kapat, aç, sil
function findKeyFor(interaction) {
  const code = interaction.options.getString('key');
  const user = interaction.options.getUser('kullanici');
  const name = interaction.options.getString('isim');
  if (code) {
    const c = KEYS.normKey(code);
    return c ? KEYS.view(c) : null;
  }
  if (user) return KEYS.byDiscord(user.id);
  if (name) return KEYS.byName(name);
  return undefined;
}

async function handleKeyCommand(interaction) {
  if (!isOwner(interaction.member)) {
    return interaction.reply({ content: `Bu komutu sadece ${OWNER_ROLE_NAME} rolü kullanabilir.`, flags: MessageFlags.Ephemeral });
  }
  if (!keysOn()) return interaction.reply({ content: 'Key sistemi kapalı (sunucuda KEY_SECRET ayarlı değil).', flags: MessageFlags.Ephemeral });
  const sub = interaction.options.getSubcommand();
  const v = findKeyFor(interaction);
  if (v === undefined) return interaction.reply({ content: 'Bir **key**, **kullanıcı** veya oyundaki **isim** seç.', flags: MessageFlags.Ephemeral });
  if (!v) return interaction.reply({ content: 'Böyle bir key bulunamadı.', flags: MessageFlags.Ephemeral });
  let out = v;
  let title = '🔑 Key Bilgisi';
  if (sub === 'kapat') { out = KEYS.setRevoked(v.key, true); title = '⛔ Key kapatıldı'; }
  else if (sub === 'ac') { out = KEYS.setRevoked(v.key, false); title = '✅ Key açıldı'; }
  else if (sub === 'sil') { out = KEYS.remove(v.key) || v; title = '🗑️ Key silindi'; }
  if (sub !== 'bilgi') {
    keyLog(`${title} · ${interaction.user} tarafından (Discord'dan).`, out);
    saveAll(true);
  }
  await interaction.reply({ embeds: [keyInfoEmbed(out, title)], flags: MessageFlags.Ephemeral });
}

const KEY_EVENT_TEXT = {
  revoke: '⛔ Key oyundan **kapatıldı**',
  restore: '✅ Key oyundan **açıldı**',
  unbind: '🔓 Key oyundan **serbest bırakıldı** (hesap kayıtları silindi)',
  delete: '🗑️ Key oyundan **silindi**',
};

// ---------- TİCKET FONKSİYONLARI ----------
function buildTicketMenu() {
  const menu = new StringSelectMenuBuilder()
    .setCustomId('ticket_select')
    .setPlaceholder('Bir konu seç')
    .addOptions(
      Object.entries(TICKET_TYPES).map(([value, t]) => ({
        label: t.label,
        description: t.description,
        value,
      })),
    );
  return new ActionRowBuilder().addComponents(menu);
}

async function handleTicketCreate(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  // menüyü sıfırla ki aynı konu tekrar seçilebilsin
  interaction.message.edit({ components: [buildTicketMenu()] }).catch(() => {});

  const key = interaction.values[0];
  const type = TICKET_TYPES[key];
  const { guild, user } = interaction;

  // aynı konuda zaten açık talep var mı?
  const existing = guild.channels.cache.find((c) => c.topic === `ticket:${user.id}:${key}`);
  if (existing) {
    return interaction.editReply(`Bu kategoride zaten açık bir talebin var: ${existing}`);
  }

  const staffRoles = guild.roles.cache.filter((r) => STAFF_ROLE_NAMES.includes(r.name));
  const userAllow = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.AttachFiles,
    PermissionFlagsBits.EmbedLinks,
  ];

  const overwrites = [
    { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] }, // herkes göremez
    { id: user.id, allow: userAllow },
    { id: client.user.id, allow: [...userAllow, PermissionFlagsBits.ManageChannels] },
  ];
  if (staffRoles.size) staffRoles.forEach((role) => overwrites.push({ id: role.id, allow: userAllow }));
  else console.log('Yetkili rolleri bulunamadı. STAFF_ROLE_NAMES değerini kontrol et.');

  const channel = await guild.channels.create({
    name: `${key}-${user.username}`,
    type: ChannelType.GuildText,
    topic: `ticket:${user.id}:${key}`,
    parent: process.env.TICKET_CATEGORY_ID || undefined,
    permissionOverwrites: overwrites,
  });

  const closeButton = new ButtonBuilder()
    .setCustomId('ticket_close')
    .setLabel('Talebi Kapat')
    .setStyle(ButtonStyle.Danger);

  if (key === KEY_TICKET) {
    // key talebi: form ile key verilir
    await sendKeyIntro(channel, user, closeButton);
  } else {
    const embed = new EmbedBuilder()
      .setColor(WHITE)
      .setTitle(type.label)
      .setDescription(
        `Merhaba ${user}, destek talebi açtığın için teşekkürler.\nLütfen neye ihtiyacın olduğunu yaz, bir yetkili en kısa sürede yardımcı olacak.`,
      )
      .setFooter({ text: 'lyriiccsFx • Destek Sistemi' });

    await channel.send({
      content: `${user} ${staffRoles.map((r) => r.toString()).join(' ')}`,
      embeds: [embed],
      components: [new ActionRowBuilder().addComponents(closeButton)],
    });
  }

  await interaction.editReply(`Talebin hazır: ${channel}`);
}

async function handleTicketClose(interaction) {
  const topic = interaction.channel.topic || '';
  if (!topic.startsWith('ticket:')) return;

  // sadece lyriiccs, Asistan ve Destek rolleri kapatabilir (key talebini açan kişi de kendi talebini kapatabilir)
  const ownKeyTicket = topic === `ticket:${interaction.user.id}:${KEY_TICKET}`;
  const canClose = ownKeyTicket || interaction.member.roles.cache.some((r) => STAFF_ROLE_NAMES.includes(r.name));

  if (!canClose) {
    return interaction.reply({
      content: 'Bu talebi sadece yetkililer kapatabilir.',
      flags: MessageFlags.Ephemeral,
    });
  }

  await interaction.reply('Talep 5 saniye içinde kapatılıyor...');
  setTimeout(() => interaction.channel.delete().catch(console.error), 5000);
}

// ---------- BAŞVURU FONKSİYONLARI ----------
async function handleApply(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const key = interaction.customId.replace('apply_', '');
  const app = APPLICATIONS[key];
  if (!app) return interaction.editReply('Bu başvuru türü bulunamadı.');

  const { guild, user } = interaction;

  // başvurular kapalıysa sadece lyriiccs rolü başvurabilir
  if (!settings.applicationsOpen && !isOwner(interaction.member)) {
    return interaction.editReply('Başvurular şu an kapalı. Açıldığında duyuru yapılacak.');
  }

  // zaten açık bir başvuru kanalı var mı?
  const existing = guild.channels.cache.find((c) => c.topic && c.topic.startsWith(`application:${user.id}:`));
  if (existing) {
    return interaction.editReply(`Zaten açık bir başvuru kanalın var: ${existing}`);
  }

  const staffRoles = guild.roles.cache.filter((r) => APPLICATION_STAFF_ROLE_NAMES.includes(r.name));
  const userAllow = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.AttachFiles,
    PermissionFlagsBits.EmbedLinks,
  ];

  const overwrites = [
    { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] }, // herkes göremez
    { id: user.id, allow: userAllow },
    { id: client.user.id, allow: [...userAllow, PermissionFlagsBits.ManageChannels] },
  ];
  if (staffRoles.size) staffRoles.forEach((role) => overwrites.push({ id: role.id, allow: userAllow }));
  else console.log('Başvuru yetkili rolleri bulunamadı. APPLICATION_STAFF_ROLE_NAMES değerini kontrol et.');

  const channel = await guild.channels.create({
    name: `basvuru-${user.username}`,
    type: ChannelType.GuildText,
    topic: `application:${user.id}:${key}`,
    parent: process.env.APPLICATION_CATEGORY_ID || undefined,
    permissionOverwrites: overwrites,
  });

  await interaction.editReply(`Başvuru kanalın hazır: ${channel}`);

  const total = APPLICATION_QUESTIONS.length;
  const intro = new EmbedBuilder()
    .setColor(WHITE)
    .setTitle(`${app.label} Başvurusu`)
    .setDescription(
      `Merhaba ${user}! Sana ${total} soru soracağım.\n` +
      'Her soruyu **tek mesajla** cevapla. Her soru için 10 dakikan var.\n' +
      'Vazgeçersen aşağıdaki butonla başvuruyu kapatabilirsin.',
    )
    .setFooter({ text: 'lyriiccsFx • Başvuru Sistemi' });

  const closeRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('app_close')
      .setLabel('Başvuruyu Kapat')
      .setStyle(ButtonStyle.Danger),
  );

  try {
    await channel.send({ content: `${user}`, embeds: [intro], components: [closeRow] });

    for (let i = 0; i < total; i++) {
      await channel.send(`**Soru ${i + 1}/${total}:** ${APPLICATION_QUESTIONS[i]}`);

      const collected = await channel
        .awaitMessages({
          filter: (m) => m.author.id === user.id,
          max: 1,
          time: APPLICATION_ANSWER_TIME,
          errors: ['time'],
        })
        .catch(() => null);

      if (!collected || !collected.size) {
        // süre doldu (veya kanal silindi)
        await channel.send('Süre doldu, başvuru kanalı 10 saniye içinde kapanıyor. İstersen tekrar başvurabilirsin.').catch(() => {});
        setTimeout(() => channel.delete().catch(() => {}), 10000);
        return;
      }
    }

    await channel.send(
      `Başvurun alındı, teşekkürler ${user}! Yetkililer inceleyip sana dönüş yapacak.\n` +
      `${staffRoles.map((r) => r.toString()).join(' ')} yeni bir başvuru tamamlandı.`,
    );
  } catch (err) {
    console.log('Başvuru akışı durdu:', err.message);
  }
}

async function handleAppClose(interaction) {
  const topic = interaction.channel.topic || '';
  if (!topic.startsWith('application:')) return;

  const ownerId = topic.split(':')[1];
  const isStaff = interaction.member.roles.cache.some((r) => APPLICATION_STAFF_ROLE_NAMES.includes(r.name));

  if (interaction.user.id !== ownerId && !isStaff) {
    return interaction.reply({
      content: 'Bu başvuruyu sadece başvuran kişi veya yetkililer kapatabilir.',
      flags: MessageFlags.Ephemeral,
    });
  }

  await interaction.reply('Başvuru 5 saniye içinde kapatılıyor...');
  setTimeout(() => interaction.channel.delete().catch(console.error), 5000);
}

// ---------- HAZIR ----------
client.once('clientReady', async () => {
  console.log(`Çevrimiçi: ${client.user.tag}`);
  client.user.setActivity('lyriiccsFx', { type: ActivityType.Watching });

  // önce kayıtlı verileri geri yükle (levels, davetler, ayarlar, key'ler)
  try { await loadAll(); } catch (e) { console.log('Veriler yüklenemedi:', e.message); }
  if (KEYS) KEYS.ready();
  loaded = true;
  if (dirty) saveAll(true);
  setInterval(() => saveAll(false), 60 * 1000);   // değişiklik varsa dakikada bir yedek
  if (KEYS) {
    for (const [ev, text] of Object.entries(KEY_EVENT_TEXT)) {
      KEYS.events.on(ev, (v) => { if (v) keyLog(text + '.', v); saveAll(true); });
    }
  }

  const commands = [
    new SlashCommandBuilder().setName('rank').setDescription('Seviyeni ve XP\'ni gör'),
    new SlashCommandBuilder()
      .setName('ticketpanel')
      .setDescription('Destek paneli bu kanala gönderilir')
      .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
    new SlashCommandBuilder()
      .setName('applypanel')
      .setDescription('Başvuru paneli bu kanala gönderilir (sadece lyriiccs rolü)'),
    new SlashCommandBuilder()
      .setName('applications')
      .setDescription('Başvuruları aç, kapat veya durumuna bak (sadece lyriiccs rolü)')
      .addStringOption((o) =>
        o
          .setName('action')
          .setDescription('Ne yapmak istiyorsun?')
          .setRequired(true)
          .addChoices(
            { name: 'Aç', value: 'open' },
            { name: 'Kapat', value: 'close' },
            { name: 'Durum', value: 'status' },
          ),
      ),
    new SlashCommandBuilder()
      .setName('invite')
      .setDescription('Davet yarışması')
      .addSubcommand((s) => s.setName('leaderboard').setDescription('Davet yarışması sıralamasını göster'))
      .addSubcommand((s) => s.setName('stats').setDescription('Kendi davet istatistiklerini göster'))
      .addSubcommand((s) =>
        s
          .setName('setup')
          .setDescription('Davet yarışmasını ayarla (sadece lyriiccs rolü)')
          .addStringOption((o) =>
            o.setName('start').setDescription('Başlangıç: 01.12.2026 veya 01.12.2026 18:00 (Türkiye saati)').setRequired(true),
          )
          .addStringOption((o) =>
            o.setName('end').setDescription('Bitiş: 31.12.2026 veya 31.12.2026 23:59 (Türkiye saati)').setRequired(true),
          )
          .addStringOption((o) => o.setName('prize1').setDescription('1. ödül (örn: $30)').setRequired(true))
          .addStringOption((o) => o.setName('prize2').setDescription('2. ödül (isteğe bağlı)'))
          .addStringOption((o) => o.setName('prize3').setDescription('3. ödül (isteğe bağlı)'))
          .addBooleanOption((o) => o.setName('reset').setDescription('Eski davet verilerini sil (yeni yarışma için True seç)')),
      ),
    (() => {
      const b = new SlashCommandBuilder().setName('key').setDescription('LyricsFx key\'leri (sadece lyriiccs rolü)');
      const opts = (s) => s
        .addStringOption((o) => o.setName('key').setDescription('Key (LYFX-....)'))
        .addUserOption((o) => o.setName('kullanici').setDescription('Discord kullanıcısı'))
        .addStringOption((o) => o.setName('isim').setDescription('Oyundaki (Minecraft) adı'));
      b.addSubcommand((s) => opts(s.setName('bilgi').setDescription('Key\'i kim kullanıyor, hangi hesaplar oyunda?')));
      b.addSubcommand((s) => opts(s.setName('kapat').setDescription('Key\'i kapat (kullanan herkes oyundan atılır)')));
      b.addSubcommand((s) => opts(s.setName('ac').setDescription('Kapalı key\'i tekrar aç')));
      b.addSubcommand((s) => opts(s.setName('sil').setDescription('Key\'i tamamen sil (bir daha çalışmaz)')));
      return b;
    })(),
  ];

  for (const guild of client.guilds.cache.values()) {
    await guild.commands.set(commands);
    await cacheInvites(guild);
  }
});

client.on('guildCreate', (guild) => cacheInvites(guild));

// ---------- DAVET OLAYLARI ----------
client.on('inviteCreate', (invite) => {
  const gid = invite.guild?.id;
  if (!gid) return;
  if (!inviteCache.has(gid)) inviteCache.set(gid, new Map());
  inviteCache.get(gid).set(invite.code, toCacheEntry(invite));
});

client.on('inviteDelete', (invite) => {
  const gid = invite.guild?.id;
  if (!gid) return;
  // kullanım limiti dolduğu için silinen davet son katılımı açıklayabilir, bu yüzden kısa süre sonra sil
  setTimeout(() => inviteCache.get(gid)?.delete(invite.code), 10000);
});

client.on('guildMemberAdd', (member) => {
  if (member.user.bot) return;
  inviteQueue = inviteQueue
    .then(() => trackJoin(member))
    .catch((err) => console.log('Davet takibi hatası:', err.message));
});

client.on('guildMemberRemove', (member) => {
  const rec = inviteData.members[member.id];
  if (rec && !rec.left) {
    rec.left = true;
    inviteDirty = true;
  }
});

// ---------- KARŞILAMA + OTOMATİK ROL ----------
client.on('guildMemberAdd', async (member) => {
  const memberRole = member.guild.roles.cache.find((r) => r.name === MEMBER_ROLE_NAME);
  if (memberRole) {
    await member.roles.add(memberRole).catch((err) => console.log('Üye rolü verilemedi:', err.message));
  } else {
    console.log(`Rol bulunamadı: ${MEMBER_ROLE_NAME}`);
  }

  const channel = member.guild.channels.cache.get(process.env.WELCOME_CHANNEL_ID);
  if (!channel) return console.log('Karşılama kanalı bulunamadı. WELCOME_CHANNEL_ID değerini kontrol et.');

  const embed = new EmbedBuilder()
    .setColor(WHITE)
    .setTitle('Hoş geldin!')
    .setDescription(`${member}, **${member.guild.name}** sunucusuna hoş geldin! ${member.guild.memberCount}. üyemizsin.`)
    .setThumbnail(client.user.displayAvatarURL())
    .setFooter({ text: 'İyi eğlenceler!' })
    .setTimestamp();

  channel.send({ embeds: [embed] });
});

// ---------- XP SİSTEMİ ----------
const cooldowns = new Map();

client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild || !loaded) return;

  const now = Date.now();
  if (now - (cooldowns.get(message.author.id) || 0) < COOLDOWN) return;
  cooldowns.set(message.author.id, now);

  const entry = data[message.author.id] || (data[message.author.id] = { xp: 0 });
  const before = levelFromXp(entry.xp).lvl;
  entry.xp += Math.floor(Math.random() * 11) + 15; // 15-25 XP
  dirty = true;
  const after = levelFromXp(entry.xp).lvl;

  if (after > before) {
    message.channel.send(`🎉 ${message.author} **${after}.** seviyeye ulaştı!`);
    if (message.member) await updateRoles(message.member, after);
  }
});

// ---------- ETKİLEŞİMLER ----------
client.on('interactionCreate', async (interaction) => {
  try {
    if (!loaded) {
      if (interaction.isRepliable()) await interaction.reply({ content: 'Bot yeni açıldı, birkaç saniye sonra tekrar dene.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'key') await handleKeyCommand(interaction);

      if (interaction.commandName === 'rank') {
        const entry = data[interaction.user.id] || { xp: 0 };
        const { lvl, current, needed } = levelFromXp(entry.xp);
        const position =
          Object.entries(data)
            .sort((a, b) => b[1].xp - a[1].xp)
            .findIndex(([id]) => id === interaction.user.id) + 1;

        const embed = new EmbedBuilder()
          .setColor(WHITE)
          .setTitle(`${interaction.user.username} - Sıralama`)
          .setThumbnail(interaction.user.displayAvatarURL())
          .addFields(
            { name: 'Seviye', value: `${lvl}`, inline: true },
            { name: 'XP', value: `${current} / ${needed}`, inline: true },
            { name: 'Sıralama', value: position ? `#${position}` : 'Sıralamada yok', inline: true },
          )
          .setFooter({ text: 'lyriiccsFx · yazdıkça yüksel' });

        await interaction.reply({ embeds: [embed] });
      }

      if (interaction.commandName === 'invite') {
        const sub = interaction.options.getSubcommand();
        if (sub === 'leaderboard') await handleInviteLeaderboard(interaction);
        else if (sub === 'stats') await handleInviteStats(interaction);
        else if (sub === 'setup') await handleInviteSetup(interaction);
      }

      if (interaction.commandName === 'ticketpanel') {
        const lines = Object.values(TICKET_TYPES).map((t) => `**${t.label}** - ${t.description}`);
        const embed = new EmbedBuilder()
          .setColor(WHITE)
          .setTitle('Destek Talepleri')
          .setDescription(
            [
              'Talebinin konusunu seç. Sadece senin ve yetkililerin görebildiği özel bir kanal açılır.',
              '',
              ...lines,
              '',
              'Her kategoride aynı anda yalnızca bir açık talep olabilir.',
            ].join('\n'),
          )
          .setFooter({ text: 'lyriiccsFx • Destek Sistemi' });

        await interaction.channel.send({ embeds: [embed], components: [buildTicketMenu()] });
        await interaction.reply({ content: 'Panel gönderildi.', flags: MessageFlags.Ephemeral });
      }

      if (interaction.commandName === 'applypanel') {
        if (!isOwner(interaction.member)) {
          return interaction.reply({
            content: `Bu komutu sadece ${OWNER_ROLE_NAME} rolü kullanabilir.`,
            flags: MessageFlags.Ephemeral,
          });
        }

        const embed = new EmbedBuilder()
          .setColor(WHITE)
          .setTitle('Personel Başvuruları')
          .setDescription(
            [
              'lyriiccsFx topluluğunu yönetmeye yardım etmek ister misin? Başvurmak istediğin rolü aşağıdan seç, sana özel bir başvuru kanalı açılacak ve soruları orada tek tek soracağım.',
              '',
              '• **Discord Yetkilisi** — topluluk moderasyonu ve Discord desteği',
              '• **Personel** — tüm client ve topluluk ekibi',
            ].join('\n'),
          )
          .setFooter({ text: 'lyriiccsFx • Başvuru Sistemi' });

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId('apply_discord_staff')
            .setLabel('Başvur: Discord Yetkilisi')
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId('apply_staff')
            .setLabel('Başvur: Personel')
            .setStyle(ButtonStyle.Success),
        );

        await interaction.channel.send({ embeds: [embed], components: [row] });
        await interaction.reply({ content: 'Başvuru paneli gönderildi.', flags: MessageFlags.Ephemeral });
      }

      if (interaction.commandName === 'applications') {
        if (!isOwner(interaction.member)) {
          return interaction.reply({
            content: `Bu komutu sadece ${OWNER_ROLE_NAME} rolü kullanabilir.`,
            flags: MessageFlags.Ephemeral,
          });
        }

        const action = interaction.options.getString('action');
        let text;
        if (action === 'open') {
          settings.applicationsOpen = true;
          saveSettings();
          text = '✅ Başvurular **açıldı**. Artık herkes başvurabilir.';
        } else if (action === 'close') {
          settings.applicationsOpen = false;
          saveSettings();
          text = '🔒 Başvurular **kapatıldı**. Sadece ' + OWNER_ROLE_NAME + ' rolü başvurabilir.';
        } else {
          text = `Başvurular şu an: **${settings.applicationsOpen ? 'AÇIK' : 'KAPALI'}**`;
        }
        await interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
      }
    } else if (interaction.isStringSelectMenu() && interaction.customId === 'ticket_select') {
      await handleTicketCreate(interaction);
    } else if (interaction.isButton() && interaction.customId === 'ticket_close') {
      await handleTicketClose(interaction);
    } else if (interaction.isButton() && interaction.customId.startsWith('apply_')) {
      await handleApply(interaction);
    } else if (interaction.isButton() && interaction.customId === 'app_close') {
      await handleAppClose(interaction);
    } else if (interaction.isButton() && interaction.customId.startsWith('keyform:')) {
      await openKeyForm(interaction, interaction.customId.split(':')[1]);
    } else if (interaction.isModalSubmit() && interaction.customId.startsWith('keymodal:')) {
      await handleKeyForm(interaction, interaction.customId.split(':')[1]);
    } else if (interaction.isButton() && interaction.customId.startsWith('keyok:')) {
      await handleKeyConfirm(interaction, interaction.customId.split(':')[1]);
    }
  } catch (err) {
    console.error(err);
    const text = 'Bir şeyler ters gitti. Lütfen yetkililere haber ver.';
    if (interaction.deferred || interaction.replied) interaction.editReply(text).catch(() => {});
    else if (interaction.isRepliable()) interaction.reply({ content: text, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
});

// ---------- BAŞLAT ----------
// Render yeniden başlatırken (SIGTERM) son değişiklikleri kaydet
async function shutdown() {
  try { await Promise.race([saveAll(true), new Promise((r) => setTimeout(r, 8000))]); } catch {}
  process.exit(0);
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

function start(opts = {}) {
  KEYS = opts.keys || null;
  const token = process.env.DISCORD_TOKEN || process.env.TOKEN;
  if (!token) return console.log('DISCORD_TOKEN yok: Discord botu başlatılmadı.');
  client.login(token).catch((e) => {
    console.log('Discord botu giriş yapamadı:', e.message);
    if (KEYS) KEYS.ready();
  });
}
module.exports = { start, _test: { handleKeyForm, handleKeyConfirm, openKeyForm, handleKeyCommand, sendKeyIntro, loadAll, saveAll, applyData, snapshot, setKeys: (k) => { KEYS = k; }, setLoaded: (v) => { loaded = v; }, client } };

// tek başına da çalışır (node bot.js), ama o zaman key sistemi yoktur
if (require.main === module) start();
