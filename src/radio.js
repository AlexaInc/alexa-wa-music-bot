'use strict';
/**
 * Sri Lankan live-radio stations — ported 1:1 from AlexaxMusic
 * (alexa/plugins/callbacks.py `links` table + helpers/radio.py names).
 * Telegram used inline buttons; WhatsApp uses the text command
 * `!radio <number|name>`.
 */
const STATIONS = [
  ['Hiru FM', 'https://radio.lotustechnologieslk.net:2020/stream/hirufmgarden'],
  ['Shaa FM', 'https://radio.lotustechnologieslk.net:2020/stream/shaafmgarden'],
  ['FM Derana', 'https://cp12.serverse.com/proxy/fmderana/stream'],
  ['ITN FM', 'https://cp12.serverse.com/proxy/itnfm?mp=/stream'],
  ['Rhythm FM', 'https://dc02.onlineradio.voaplus.com/rhythmfm'],
  ['NuWaaV K-Pop', 'https://streaming.live365.com/a46701'],
  ['Sirasa FM', 'http://live.trusl.com:1170/listen.pls'],
  ['Kiss FM', 'https://srv01.onlineradio.voaplus.com/kissfm'],
  ['Lakhada FM', 'https://cp12.serverse.com/proxy/itnfm?mp=/stream'],
  ['ABC Gold FM', 'https://radio.lotustechnologieslk.net:8000/stream/1/'],
  ['bestcoast.fm', 'https://streams.radio.co/sea5dddd6b/listen'],
  ['Bathusha Radio', 'https://eu10.fastcast4u.com:14550/stream'],
  ['E FM', 'http://207.148.74.192:7860/stream.mp3'],
  ['Fox', 'https://cp11.serverse.com/proxy/foxfm/stream/;stream.mp3'],
  ['Freefm.lk', 'https://stream.zeno.fm/z7q96fbw7rquv'],
  ['Imai FM Radio', 'https://centova71.instainternet.com/proxy/imaifmradio?mp=/stream/1/'],
  ['Krushi Radio', 'https://radioserver.krushiradio.lk:8000/radio.mp3'],
  ['Lite FM', 'https://srv01.onlineradio.voaplus.com/lite878'],
  ['LiveFM', 'https://cp11.serverse.com/proxy/livefm?mp=/stream'],
  ['Neth FM', 'http://cp11.serverse.com:7669/stream/1/'],
  ['Ran FM', 'http://207.148.74.192:7860/ran.mp3'],
  ['Rangiri Sri Lanka Radio', 'https://rangiri.radioca.st/stream/1/'],
  ['Rasa FM', 'https://sonic01.instainternet.com/8084/stream'],
  ['Real Radio', 'https://srv01.onlineradio.voaplus.com/realfm'],
  ['Shakthi FM', 'http://live.trusl.com:1160/stream/1/'],
  ['Red FM', 'https://shaincast.caster.fm:47830/listen.mp3'],
  ['Shraddha Radio', 'https://cp11.serverse.com/proxy/kqxjpewq?mp=/stream/1/'],
  ['Shree FM', 'http://207.148.74.192:7860/stream2.mp3'],
  ['Siyatha FM', 'https://dc02.onlineradio.voaplus.com/siyathafm'],
  ['Sitha FM', 'https://shaincast.caster.fm:48148/listen.mp3'],
  ['SLBC City FM', 'https://stream.zeno.fm/53g2h8033d0uv'],
  ['SLBC Kandurata FM', 'http://220.247.227.20:8000/kandystream'],
  ['SLBC Radio Sri Lanka', 'http://220.247.227.20:8000/RSLstream'],
  ['SLBC Tamil National Service', 'http://220.247.227.6:8000/Tnsstream'],
  ['SLBC Sinhala Commercial Service', 'https://stream.zeno.fm/fkq6fvc43d0uv.aac'],
  ['SLBC Thendral FM', 'http://220.247.227.20:8000/Threndralstream'],
  ['Sun FM', 'https://radio.lotustechnologieslk.net:2020/stream/sunfmgarden/stream/1/'],
  ['SLCB Sinhala National Service', 'http://220.247.227.6:8000/Snsstream'],
  ['Sooriyan FM', 'https://radio.lotustechnologieslk.net:2020/stream/sooriyanfmgarden/stream/1/'],
  ['V FM Radio', 'https://dc1.serverse.com/proxy/fmlanka/stream/1/'],
  ['Vasantham', 'https://cp12.serverse.com/proxy/vasanthamfm/stream/1/'],
  ['Yes FM', 'http://live.trusl.com:1150/stream/1/'],
  ['Waharaka Radio', 'http://s6.voscast.com:8112/stream/1/'],
  ['Y FM', 'https://mbc.thestreamtech.com:7032/'],
].map(([name, url], i) => ({ n: i + 1, name, url }));

/** AlexaxMusic's !247 command: NuWaaV K-Pop 24/7 (play.py special case). */
const STATION_247 = {
  n: 0,
  name: 'NuWaaV Radio (K-Pop 24/7)',
  url: 'https://nuwaav.com/radio/8020/radio.mp3',
};

/** Find by 1-based number or fuzzy name match ("hiru", "slbc city"…). */
function findStation(query) {
  if (query == null) return null;
  const q = String(query).trim();
  if (!q) return null;
  if (/^\d+$/.test(q)) {
    const n = parseInt(q, 10);
    return STATIONS.find((s) => s.n === n) || null;
  }
  const needleRaw = q.toLowerCase();
  const needle = needleRaw.replace(/[^a-z0-9]/g, '');
  // exact / startsWith first, then substring on normalized names
  let hit = STATIONS.find((s) => s.name.toLowerCase() === needleRaw);
  if (hit) return hit;
  hit = STATIONS.find((s) => s.name.toLowerCase().startsWith(needleRaw));
  if (hit) return hit;
  hit = STATIONS.find((s) => s.name.toLowerCase().replace(/[^a-z0-9]/g, '').includes(needle));
  return hit || null;
}

function listText() {
  return STATIONS.map((s) => `${s.n}. *${s.name}*`).join('\n');
}

module.exports = { STATIONS, STATION_247, findStation, listText };
