function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makePlayer(id, name, role, batSkill, bowlSkill) {
  const parts = name.trim().split(/\s+/);
  const initials = parts.length >= 2 ? `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase() : name.slice(0, 2).toUpperCase();
  return { id, name, role, batSkill, bowlSkill, initials };
}

const FRANCHISES = [
  {
    id: 'rst',
    name: 'Royal Strikers',
    short: 'RST',
    city: 'Zenithabad',
    venue: 'Orion Park, Zenithabad',
    color: '#ef4444',
    secondary: '#7f1d1d',
    squad: [
      makePlayer('rst-1', 'Aarav Kulkarni', 'opener', 9, 2),
      makePlayer('rst-2', 'Devansh Rao', 'opener', 8, 2),
      makePlayer('rst-3', 'Kian Deshmukh', 'middle order', 9, 3),
      makePlayer('rst-4', 'Riyan Sengupta', 'middle order', 8, 2),
      makePlayer('rst-5', 'Nikhil Menon', 'wicket-keeper', 7, 1),
      makePlayer('rst-6', 'Tanishq Verma', 'finisher', 8, 4),
      makePlayer('rst-7', 'Samarth Joshi', 'all-rounder', 7, 7),
      makePlayer('rst-8', 'Pranav Nair', 'all-rounder', 6, 8),
      makePlayer('rst-9', 'Kabir Chawla', 'spinner', 3, 9),
      makePlayer('rst-10', 'Vivaan Tiwari', 'seamer', 2, 9),
      makePlayer('rst-11', 'Reyansh Hegde', 'seamer', 2, 8),
      makePlayer('rst-12', 'Arjun Bhat', 'middle order', 7, 2),
      makePlayer('rst-13', 'Harshvardhan Pillai', 'spinner', 3, 7),
      makePlayer('rst-14', 'Ishaan Sethi', 'seamer', 2, 7),
    ],
  },
  {
    id: 'cti',
    name: 'Coastal Titans',
    short: 'CTI',
    city: 'Bayport',
    venue: 'Harbourfront Oval, Bayport',
    color: '#38bdf8',
    secondary: '#0c4a6e',
    squad: [
      makePlayer('cti-1', 'Yashwin Shetty', 'opener', 9, 2),
      makePlayer('cti-2', 'Rohan Kamath', 'opener', 8, 2),
      makePlayer('cti-3', 'Aditya Salunkhe', 'middle order', 8, 3),
      makePlayer('cti-4', 'Siddharth Iyer', 'middle order', 8, 2),
      makePlayer('cti-5', 'Parthiv Gokhale', 'wicket-keeper', 7, 1),
      makePlayer('cti-6', 'Daksh Malhotra', 'finisher', 8, 3),
      makePlayer('cti-7', 'Vihaan Krishnan', 'all-rounder', 7, 7),
      makePlayer('cti-8', 'Omkar Sawant', 'all-rounder', 6, 8),
      makePlayer('cti-9', 'Zorawar Gill', 'spinner', 3, 8),
      makePlayer('cti-10', 'Nakul Bhasin', 'seamer', 2, 9),
      makePlayer('cti-11', 'Tejas Kulkarni', 'seamer', 2, 8),
      makePlayer('cti-12', 'Manav Parekh', 'middle order', 7, 2),
      makePlayer('cti-13', 'Chirag Nadkarni', 'spinner', 3, 7),
      makePlayer('cti-14', 'Shaurya Rane', 'seamer', 2, 7),
    ],
  },
  {
    id: 'nkn',
    name: 'Northern Knights',
    short: 'NKN',
    city: 'Northvale',
    venue: 'Frostpeak Ground, Northvale',
    color: '#f59e0b',
    secondary: '#78350f',
    squad: [
      makePlayer('nkn-1', 'Aryan Sandhu', 'opener', 8, 2),
      makePlayer('nkn-2', 'Kabir Bedi', 'opener', 8, 2),
      makePlayer('nkn-3', 'Raghav Khanna', 'middle order', 9, 3),
      makePlayer('nkn-4', 'Hriday Kapur', 'middle order', 7, 2),
      makePlayer('nkn-5', 'Saurav Luthra', 'wicket-keeper', 7, 1),
      makePlayer('nkn-6', 'Udayvir Grewal', 'finisher', 8, 4),
      makePlayer('nkn-7', 'Lakshay Arora', 'all-rounder', 7, 7),
      makePlayer('nkn-8', 'Maanav Virk', 'all-rounder', 6, 8),
      makePlayer('nkn-9', 'Farhan Qureshi', 'spinner', 3, 9),
      makePlayer('nkn-10', 'Jaskaran Sidhu', 'seamer', 2, 9),
      makePlayer('nkn-11', 'Darshan Rana', 'seamer', 2, 8),
      makePlayer('nkn-12', 'Yuvraj Ahluwalia', 'middle order', 7, 2),
      makePlayer('nkn-13', 'Gautam Dhillon', 'spinner', 3, 7),
      makePlayer('nkn-14', 'Nitin Sohi', 'seamer', 2, 7),
    ],
  },
  {
    id: 'dch',
    name: 'Deccan Chargers',
    short: 'DCH',
    city: 'Amberpet',
    venue: 'Plateau Arena, Amberpet',
    color: '#a855f7',
    secondary: '#581c87',
    squad: [
      makePlayer('dch-1', 'Tarun Reddy', 'opener', 9, 2),
      makePlayer('dch-2', 'Karthik Varma', 'opener', 8, 2),
      makePlayer('dch-3', 'Nithin Naidu', 'middle order', 8, 3),
      makePlayer('dch-4', 'Shravan Raju', 'middle order', 8, 2),
      makePlayer('dch-5', 'Vikramaditya Chowdary', 'wicket-keeper', 7, 1),
      makePlayer('dch-6', 'Rishabh Goud', 'finisher', 8, 4),
      makePlayer('dch-7', 'Anirudh Murthy', 'all-rounder', 7, 7),
      makePlayer('dch-8', 'Sai Prasad', 'all-rounder', 6, 8),
      makePlayer('dch-9', 'Venkat Subramanian', 'spinner', 3, 9),
      makePlayer('dch-10', 'Harish Yadav', 'seamer', 2, 9),
      makePlayer('dch-11', 'Murali Krishna', 'seamer', 2, 8),
      makePlayer('dch-12', 'Pavan Kumar', 'middle order', 7, 2),
      makePlayer('dch-13', 'Surya Teja', 'spinner', 3, 7),
      makePlayer('dch-14', 'Bharath Simha', 'seamer', 2, 7),
    ],
  },
  {
    id: 'mmv',
    name: 'Metro Mavericks',
    short: 'MMV',
    city: 'Metro City',
    venue: 'Skyline Stadium, Metro City',
    color: '#10b981',
    secondary: '#064e3b',
    squad: [
      makePlayer('mmv-1', 'Zayn Merchant', 'opener', 9, 2),
      makePlayer('mmv-2', 'Neil Chatterjee', 'opener', 8, 2),
      makePlayer('mmv-3', 'Ayaan Bose', 'middle order', 8, 2),
      makePlayer('mmv-4', 'Kushal Banerjee', 'middle order', 8, 3),
      makePlayer('mmv-5', 'Rohan Dasgupta', 'wicket-keeper', 7, 1),
      makePlayer('mmv-6', 'Arnav Sen', 'finisher', 8, 4),
      makePlayer('mmv-7', 'Devraj Mukherjee', 'all-rounder', 7, 7),
      makePlayer('mmv-8', 'Shubham Roy', 'all-rounder', 6, 8),
      makePlayer('mmv-9', 'Tushar Ghosh', 'spinner', 3, 9),
      makePlayer('mmv-10', 'Pratik Mitra', 'seamer', 2, 9),
      makePlayer('mmv-11', 'Ankit Saha', 'seamer', 2, 8),
      makePlayer('mmv-12', 'Ritam Dutta', 'middle order', 7, 2),
      makePlayer('mmv-13', 'Soham Nandi', 'spinner', 3, 7),
      makePlayer('mmv-14', 'Deepak Kar', 'seamer', 2, 7),
    ],
  },
  {
    id: 'dfc',
    name: 'Desert Falcons',
    short: 'DFC',
    city: 'Sunreach',
    venue: 'Dune Bowl, Sunreach',
    color: '#f97316',
    secondary: '#7c2d12',
    squad: [
      makePlayer('dfc-1', 'Rathore Singh', 'opener', 8, 2),
      makePlayer('dfc-2', 'Karanveer Solanki', 'opener', 8, 2),
      makePlayer('dfc-3', 'Digvijay Chauhan', 'middle order', 9, 3),
      makePlayer('dfc-4', 'Mahendra Gehlot', 'middle order', 8, 2),
      makePlayer('dfc-5', 'Bhanu Pratap', 'wicket-keeper', 7, 1),
      makePlayer('dfc-6', 'Yashpal Rathod', 'finisher', 8, 4),
      makePlayer('dfc-7', 'Lokesh Sisodia', 'all-rounder', 7, 7),
      makePlayer('dfc-8', 'Himanshu Parihar', 'all-rounder', 6, 8),
      makePlayer('dfc-9', 'Imran Mirza', 'spinner', 3, 9),
      makePlayer('dfc-10', 'Sandeep Bishnoi', 'seamer', 2, 9),
      makePlayer('dfc-11', 'Vikas Tanwar', 'seamer', 2, 8),
      makePlayer('dfc-12', 'Narendra Bhati', 'middle order', 7, 2),
      makePlayer('dfc-13', 'Sumit Charan', 'spinner', 3, 7),
      makePlayer('dfc-14', 'Rajveer Shekhawat', 'seamer', 2, 7),
    ],
  },
  {
    id: 'emb',
    name: 'Emerald Blazers',
    short: 'EMB',
    city: 'Greenhaven',
    venue: 'Verdant Ground, Greenhaven',
    color: '#22c55e',
    secondary: '#14532d',
    squad: [
      makePlayer('emb-1', 'Akashdeep Negi', 'opener', 8, 2),
      makePlayer('emb-2', 'Bhaskar Rawat', 'opener', 8, 2),
      makePlayer('emb-3', 'Chetan Bisht', 'middle order', 8, 3),
      makePlayer('emb-4', 'Dheeraj Joshi', 'middle order', 8, 2),
      makePlayer('emb-5', 'Eshan Pant', 'wicket-keeper', 7, 1),
      makePlayer('emb-6', 'Gaurav Bhandari', 'finisher', 8, 4),
      makePlayer('emb-7', 'Hemant Thapa', 'all-rounder', 7, 7),
      makePlayer('emb-8', 'Inderjeet Bora', 'all-rounder', 6, 8),
      makePlayer('emb-9', 'Jatin Kandpal', 'spinner', 3, 9),
      makePlayer('emb-10', 'Kailash Mehra', 'seamer', 2, 9),
      makePlayer('emb-11', 'Lalit Chauhan', 'seamer', 2, 8),
      makePlayer('emb-12', 'Mohit Pande', 'middle order', 7, 2),
      makePlayer('emb-13', 'Naveen Koranga', 'spinner', 3, 7),
      makePlayer('emb-14', 'Pankaj Arya', 'seamer', 2, 7),
    ],
  },
  {
    id: 'thw',
    name: 'Thunder Wolves',
    short: 'THW',
    city: 'Ironbridge',
    venue: 'Stormfield, Ironbridge',
    color: '#6366f1',
    secondary: '#312e81',
    squad: [
      makePlayer('thw-1', 'Rishit Saxena', 'opener', 9, 2),
      makePlayer('thw-2', 'Kunal Srivastava', 'opener', 8, 2),
      makePlayer('thw-3', 'Mayank Dubey', 'middle order', 8, 3),
      makePlayer('thw-4', 'Nikhilesh Mishra', 'middle order', 8, 2),
      makePlayer('thw-5', 'Ojas Pandey', 'wicket-keeper', 7, 1),
      makePlayer('thw-6', 'Prashant Shukla', 'finisher', 8, 4),
      makePlayer('thw-7', 'Qasim Ansari', 'all-rounder', 7, 7),
      makePlayer('thw-8', 'Raghvendra Bajpai', 'all-rounder', 6, 8),
      makePlayer('thw-9', 'Shashank Tripathi', 'spinner', 3, 9),
      makePlayer('thw-10', 'Tarunesh Awasthi', 'seamer', 2, 9),
      makePlayer('thw-11', 'Utkarsh Dwivedi', 'seamer', 2, 8),
      makePlayer('thw-12', 'Vaibhav Chaturvedi', 'middle order', 7, 2),
      makePlayer('thw-13', 'Yashwant Dixit', 'spinner', 3, 7),
      makePlayer('thw-14', 'Zeeshan Rizvi', 'seamer', 2, 7),
    ],
  },
  {
    id: 'crr',
    name: 'Crimson Royals',
    short: 'CRR',
    city: 'Starborough',
    venue: 'Ruby Park, Starborough',
    color: '#e11d48',
    secondary: '#881337',
    squad: [
      makePlayer('crr-1', 'Armaan Patel', 'opener', 9, 2),
      makePlayer('crr-2', 'Bhavin Shah', 'opener', 8, 2),
      makePlayer('crr-3', 'Chirayu Desai', 'middle order', 8, 3),
      makePlayer('crr-4', 'Devendra Mehta', 'middle order', 8, 2),
      makePlayer('crr-5', 'Ekansh Modi', 'wicket-keeper', 7, 1),
      makePlayer('crr-6', 'Fenil Jadeja', 'finisher', 8, 4),
      makePlayer('crr-7', 'Girish Solanki', 'all-rounder', 7, 7),
      makePlayer('crr-8', 'Hardik Vaghela', 'all-rounder', 6, 8),
      makePlayer('crr-9', 'Irfan Pathanji', 'spinner', 3, 9),
      makePlayer('crr-10', 'Jayesh Gohil', 'seamer', 2, 9),
      makePlayer('crr-11', 'Ketan Parmar', 'seamer', 2, 8),
      makePlayer('crr-12', 'Mihir Trivedi', 'middle order', 7, 2),
      makePlayer('crr-13', 'Nisarg Pandya', 'spinner', 3, 7),
      makePlayer('crr-14', 'Pratik Chauhan', 'seamer', 2, 7),
    ],
  },
  {
    id: 'azm',
    name: 'Azure Mariners',
    short: 'AZM',
    city: 'Portside',
    venue: 'Tideway Arena, Portside',
    color: '#06b6d4',
    secondary: '#164e63',
    squad: [
      makePlayer('azm-1', 'Abhinav Menon', 'opener', 9, 2),
      makePlayer('azm-2', 'Brijesh Nair', 'opener', 8, 2),
      makePlayer('azm-3', 'Cyrus Thomas', 'middle order', 8, 3),
      makePlayer('azm-4', 'Dinesh Kurian', 'middle order', 8, 2),
      makePlayer('azm-5', 'Ebin Varghese', 'wicket-keeper', 7, 1),
      makePlayer('azm-6', 'Faisal Rahman', 'finisher', 8, 4),
      makePlayer('azm-7', 'Gokul Pillai', 'all-rounder', 7, 7),
      makePlayer('azm-8', 'Hariharan Warrier', 'all-rounder', 6, 8),
      makePlayer('azm-9', 'Ishan Nambiar', 'spinner', 3, 9),
      makePlayer('azm-10', 'Jithin Panicker', 'seamer', 2, 9),
      makePlayer('azm-11', 'Karthikeya Unni', 'seamer', 2, 8),
      makePlayer('azm-12', 'Lijo Mathew', 'middle order', 7, 2),
      makePlayer('azm-13', 'Manoj Cherian', 'spinner', 3, 7),
      makePlayer('azm-14', 'Nikhil George', 'seamer', 2, 7),
    ],
  },
];

const FRANCHISE_BY_NAME = new Map(FRANCHISES.map((f) => [f.name, f]));

function getFranchise(name) {
  return FRANCHISE_BY_NAME.get(name) || FRANCHISES[0];
}

const IST_OFFSET_MS = 330 * 60 * 1000;
const SLOT_DURATION_MS = 20 * 60 * 1000; // 20 minutes = 1,200,000 ms

function getIstDayAndSlot(nowMs = Date.now()) {
  const istDate = new Date(nowMs + IST_OFFSET_MS);
  const year = istDate.getUTCFullYear();
  const month = String(istDate.getUTCMonth() + 1).padStart(2, '0');
  const dayNum = String(istDate.getUTCDate()).padStart(2, '0');
  const day = `${year}-${month}-${dayNum}`;
  const secondsSinceMidnight =
    istDate.getUTCHours() * 3600 + istDate.getUTCMinutes() * 60 + istDate.getUTCSeconds();
  const slot = Math.min(71, Math.floor(secondsSinceMidnight / 1200));
  const msIntoDay =
    (istDate.getUTCHours() * 3600 + istDate.getUTCMinutes() * 60 + istDate.getUTCSeconds()) * 1000 +
    istDate.getUTCMilliseconds();
  const elapsedInSlotMs = Math.max(0, msIntoDay - slot * SLOT_DURATION_MS);
  return { day, slot, elapsedInSlotMs };
}

function addDaysIst(dayStr, deltaDays) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const utc = Date.UTC(y, m - 1, d) + deltaDays * 86400_000;
  const dt = new Date(utc);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function slotStartIso(dayStr, slot) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const istMidnightUtcMs = Date.UTC(y, m - 1, d) - IST_OFFSET_MS;
  return new Date(istMidnightUtcMs + slot * SLOT_DURATION_MS).toISOString();
}

function generateDayFixtures(dayStr) {
  const rng = mulberry32(hashString(`fixtures:${dayStr}`));
  const fixtures = [];
  for (let slot = 0; slot < 72; slot++) {
    const idxA = Math.floor(rng() * FRANCHISES.length);
    let idxB = Math.floor(rng() * (FRANCHISES.length - 1));
    if (idxB >= idxA) idxB += 1;
    const teamA = FRANCHISES[idxA];
    const teamB = FRANCHISES[idxB];
    fixtures.push({
      day: dayStr,
      slot,
      teamA: teamA.name,
      teamB: teamB.name,
      teamAShort: teamA.short,
      teamBShort: teamB.short,
      venue: teamA.venue,
      startTs: slotStartIso(dayStr, slot),
      seed: hashString(`${dayStr}:${slot}:${teamA.short}:${teamB.short}`),
    });
  }
  return fixtures;
}

module.exports = {
  FRANCHISES,
  SLOT_DURATION_MS,
  hashString,
  mulberry32,
  getFranchise,
  getIstDayAndSlot,
  addDaysIst,
  slotStartIso,
  generateDayFixtures,
};
