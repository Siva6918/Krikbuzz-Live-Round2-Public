const { mulberry32 } = require('./league');

const SHOT_DIRECTIONS = ['extra cover', 'mid-wicket', 'long-on', 'deep square leg', 'third man', 'point', 'straight down the ground', 'fine leg'];
const DELIVERY_LINES = ['off stump', 'fourth-stump channel', 'middle and leg', 'wide outside off', 'at the stumps'];
const DELIVERY_LENGTHS = ['good length', 'full', 'short of a length', 'yorker length', 'back of a length'];

const EVENT_BANK = {
  dot: [
    '{bowler} hits a probing {length} on {line}; {batter} defends watchfully.',
    'Sharp seam movement from {bowler} — {batter} shoulders arms safely.',
    '{batter} punches firmly toward {shot}, but straight to the fielder. No run.',
    'Tight {length} delivery from {bowler}, {batter} blocks it back down the pitch.',
    '{batter} looks to work it through {shot} but finds the ring fielder.',
    'Beat the outside edge! {bowler} gets extra zip off a {length} outside off.',
    '{batter} gets right behind the line and smothers {bowler} on {line}.',
    'Respectful defence from {batter} as {bowler} keeps the pressure on.',
  ],
  single: [
    '{batter} tucks {bowler} neatly off {line} toward {shot} for a brisk single.',
    'Worked into the gap at {shot} by {batter} — easy one to rotate strike.',
    '{batter} dabs a {length} ball to {shot} and scampers through for 1.',
    'Controlled push into {shot} by {batter}, keeping the scoreboard ticking.',
    '{bowler} drifts onto {line}, and {batter} glides it down to {shot} for a single.',
    'Quick call and sharp running between the wickets! 1 run to {batter}.',
    '{batter} opens the bat face and steers {bowler} to {shot} for one.',
    'Soft hands from {batter}, dropping it near {shot} for a smart single.',
  ],
  two: [
    '{batter} clips {bowler} through {shot} — good hustle brings back two runs.',
    'Placed into the deep pocket at {shot}; {batter} pushes hard for a brace.',
    '{batter} leans into a {length} ball and drives past {shot} for 2.',
    'Whipped off the pads by {batter} toward {shot}, comfortable two.',
    'Nice placement from {batter} into {shot}; the outfielder cuts it off for two.',
    '{bowler} errs slightly on {line} and {batter} collects a tidy couple.',
    '{batter} pulls a {length} delivery into {shot} for a well-run two.',
    'Guided past the infield toward {shot} — two more on the board.',
  ],
  three: [
    'Timed sweetly through {shot}! {batter} sprints back for three before the rope.',
    '{batter} threads the gap at {shot} — superb running earns three runs.',
    'Deep outfield chase after {batter} drives {bowler} through {shot}; three taken.',
    '{batter} flicks a {length} ball past {shot} and the batters run three.',
    'Cleanly struck toward {shot}, pulled up just inside the boundary for 3.',
    '{bowler} pitches {length} and {batter} pierces {shot} for three.',
    'Exhausting sprint! {batter} picks up three into the vast {shot} gap.',
    'Elegant drive by {batter} toward {shot}, three runs added.',
  ],
  four: [
    'FOUR! {batter} creams {bowler} through {shot} — races across the turf!',
    'Cracking shot! {batter} leans into a {length} ball and dispatches it past {shot} for FOUR.',
    'FOUR! Pure timing from {batter}, piercing the {shot} gap with ease.',
    '{batter} pounces on {bowler} on {line} and hammers it through {shot} for FOUR.',
    'Glorious! {batter} transfers weight and threads {shot} to the boundary.',
    'FOUR! {bowler} offers width and {batter} slashes it past {shot}.',
    'Whipped off the toes by {batter} — rockets past {shot} for four runs!',
    'Classy stroke! {batter} finds the {shot} rope off a {length} delivery.',
  ],
  six: [
    'SIX! {batter} launches {bowler} cleanly over {shot} into the night sky!',
    'MAXIMUM! {batter} picks the {length} early and deposits it deep over {shot}!',
    'SIX! Towering strike from {batter} — sails effortlessly beyond {shot}!',
    '{batter} dances down to {bowler} and smokes it high over {shot} for SIX!',
    'Clean as a whistle! {batter} sends {bowler} into the {shot} stands for 6.',
    'SIX! Tremendous bat speed from {batter}, clearing {shot} with room to spare!',
    'Into the upper tier! {batter} latches onto {length} and muscles it over {shot}.',
    'SIX! Crowd erupts as {batter} deposits {bowler} over {shot}!',
  ],
  wide: [
    'Wide called! {bowler} strays down {line}, extra run conceded.',
    '{bowler} pushes it too wide outside off; the umpire stretches both arms.',
    'Wayward from {bowler} on {line} — signalled wide, has to re-bowl.',
    'Extra run! {bowler} loses radar and fires it wide of the tramline.',
    'Wide ball! {batter} leaves it alone as {bowler} misses {line}.',
    '{bowler} drags it down the leg side — easy wide call.',
    'Pressure showing on {bowler}, spraying a wide delivery.',
    'Drifts past the guideline; 1 wide added to the total.',
  ],
  noball: [
    'NO BALL! {bowler} oversteps the front crease — Free Hit coming up next!',
    'Siren sounds! {bowler} bowls a no-ball; {batter} gets a Free Hit next delivery.',
    'Overstepped! {bowler} concedes a no-ball and gifts a Free Hit.',
    'NO BALL from {bowler} — {batter} swings hard and a Free Hit awaits!',
    'Front-foot no-ball by {bowler}; big bonus for {batter} with a Free Hit next.',
    '{bowler} pushes the line too far — no-ball signalled, Free Hit loaded!',
    'Costly error by {bowler}, overstepping for a no-ball!',
    'No-ball! {batter} survives and earns a Free Hit on the next ball.',
  ],
  bye: [
    'Beats everyone! {batter} misses and the batters sneak a bye.',
    'Past the keeper! Sharp bounce from {bowler}, {batter} crosses for a bye.',
    'Unlucky for {bowler} — beats the bat and sneaks through for byes.',
    'Quick thinking! {batter} sprints through for a bye off {bowler}.',
    'Tricky {length} delivery evades the gloves; bye taken.',
    '{batter} swings and misses, but steals a bye.',
    'Keeper fumbles momentarily and {batter} pinches a bye.',
    'Bye! Extra run added without touching the willow.',
  ],
  legbye: [
    'Off the pads! {batter} misses the flick and takes a leg bye toward {shot}.',
    'Deflected off the thigh pad — {batter} crosses for a leg bye.',
    '{bowler} hits the pad on {line}; batters scamper a leg bye.',
    'Appeals turned down, and {batter} collects a leg bye to {shot}.',
    'Ricochets off {batter} into {shot} for a leg bye.',
    'Struck on the pad as {batter} walks across; 1 leg bye.',
    'Batters alert to the deflection and pick up a leg bye.',
    'Tucked off the pad toward {shot} — leg bye signalled.',
  ],
  caught: [
    'WICKET! {batter} holes out to {fielder} at {shot} off {bowler}!',
    'OUT! {batter} slices {bowler} straight into the safe hands of {fielder}!',
    'GOT HIM! {fielder} judges the catch brilliantly at {shot} — {batter} departs!',
    'WICKET! Mistimed lofted shot by {batter}; {fielder} settles under it!',
    '{bowler} strikes! {batter} edges a {length} ball and {fielder} makes no mistake.',
    'Caught! {batter} tries to clear {shot} but picks out {fielder} on the fence.',
    'Breakthrough for {bowler}! {batter} departs, caught by {fielder}.',
    'OUT! Sharp grab by {fielder} ends {batter}\'s stay off {bowler}!',
  ],
  bowled: [
    'BOWLED HIM! {bowler} crashes through {batter}\'s gate!',
    'WICKET! Timber! {bowler} nails the {length} on {line} and sends stumps flying!',
    'CLEAN BOWLED! {batter} plays down the wrong line as {bowler} hits the top of off!',
    'OUT! Classic {bowler} — sneaks past the bat and rattles the furniture!',
    'BOWLED! {batter} has no answer to a peach from {bowler}!',
    'Shattered! {bowler} beats {batter} for pace and uproots middle stump!',
    'WICKET! Through the defences of {batter} — {bowler} is ecstatic!',
    'Dragged on! {batter} chops {bowler} back onto the stumps!',
  ],
  lbw: [
    'LBW! Up goes the finger! {bowler} traps {batter} plumb in front!',
    'WICKET! Trapped on the crease — {batter} is LBW to {bowler}!',
    'OUT! Dead in front of middle! {bowler} gets {batter} LBW!',
    'Stone dead! {bowler} pitches {length} on {line} and pins {batter} LBW.',
    'WICKET! {batter} misses the flick and {bowler} strikes in front of the stumps!',
    'Given out LBW! That was crashing into leg stump from {bowler}.',
    '{bowler} angles it in and traps {batter} right in front!',
    'LBW! Huge appeal and the umpire raises the finger against {batter}!',
  ],
  'run out': [
    'RUN OUT! Direct hit from {fielder} catches {batter} short of the crease!',
    'WICKET! Mix-up in the middle and {fielder} rifles it in to run out {batter}!',
    'OUT! Brilliant fielding by {fielder} — {batter} is well short!',
    'Run out! {fielder} swoops in from {shot} and breaks the stumps!',
    'Disaster! Hesitation costs {batter} their wicket — {fielder} completes the run out!',
    'WICKET! Razor-sharp throw from {fielder} catches {batter} inches short!',
    'Run out! {batter} sacrifices their wicket after a tight call; {fielder} on target.',
    'OUT! Lightning work by {fielder} leaves {batter} stranded!',
  ],
  stumped: [
    'STUMPED! {batter} steps out, misses {bowler}, and {fielder} whips off the bails!',
    'WICKET! Lightning glovework from {fielder} — {batter} is stumped!',
    'OUT! {bowler} deceives {batter} in flight and {fielder} does the rest!',
    'Stumped! {batter} dragged out of the crease; {fielder} is clinical behind the stumps!',
    'WICKET! Cleverly tossed up by {bowler}, {fielder} completes a smart stumping!',
    'OUT! Beaten by the turn and {fielder} flashes the bails off in a blink!',
    'Stumped! {batter} fails to get the back foot down in time against {bowler}.',
    'WICKET! Classic trap by {bowler} and {fielder} — {batter} is stumped!',
  ],
  'caught and bowled': [
    'CAUGHT & BOWLED! {bowler} reacts like lightning to snare {batter}!',
    'WICKET! Sharp return catch by {bowler} sends {batter} packing!',
    'OUT! {batter} chips it back and {bowler} dives forward to grab it!',
    'What a catch! {bowler} holds a stinging return drive from {batter}!',
    'WICKET! {bowler} does it all alone — caught and bowled {batter}!',
    'OUT! Leading edge pops back to {bowler} for an easy caught and bowled!',
    'Reflexes! {bowler} snatches it in follow-through to dismiss {batter}!',
    'CAUGHT & BOWLED! {batter} checked the shot and {bowler} snapped it up!',
  ],
};

const DETAIL_LINES = [
  'Delivery: {length} on {line}; shot aimed toward {shot}.',
  '{bowler} hit a {length} spot on {line}, drawing the stroke toward {shot}.',
  'Pitched {length} around {line}, with the ball travelling toward {shot}.',
  'Controlled execution on {line} ({length}); action centred around {shot}.',
];

function fillTokens(template, ctx) {
  return template
    .replaceAll('{batter}', ctx.batter)
    .replaceAll('{bowler}', ctx.bowler)
    .replaceAll('{fielder}', ctx.fielder || ctx.bowler)
    .replaceAll('{shot}', ctx.shotDirection || 'mid-wicket')
    .replaceAll('{line}', ctx.deliveryLine || 'off stump')
    .replaceAll('{length}', ctx.deliveryLength || 'good length');
}

function pickVariantKey(b) {
  if (b.isWicket) return b.wicketType || 'caught';
  if (b.extraType === 'wide') return 'wide';
  if (b.extraType === 'noball') return 'noball';
  if (b.extraType === 'bye') return 'bye';
  if (b.extraType === 'legbye') return 'legbye';
  if (b.batsmanRuns === 6) return 'six';
  if (b.batsmanRuns === 4) return 'four';
  if (b.batsmanRuns === 3) return 'three';
  if (b.batsmanRuns === 2) return 'two';
  if (b.batsmanRuns === 1) return 'single';
  return 'dot';
}

function buildBallCommentaryLines(ctx, seedNum = 1) {
  const rng = mulberry32((seedNum + ctx.over * 31 + ctx.ballInOver * 7) >>> 0);
  const key = pickVariantKey(ctx);
  const pool = EVENT_BANK[key] || EVENT_BANK.dot;
  const idx = Math.floor(rng() * pool.length);
  const overLabel = `${Math.max(0, ctx.over - 1)}.${ctx.ballInOver}`;

  const line1 = `${overLabel}: ${fillTokens(pool[idx], ctx)}`;
  const detailIdx = Math.floor(rng() * DETAIL_LINES.length);
  const line2 = fillTokens(DETAIL_LINES[detailIdx], ctx);

  const lines = [line1, line2];
  const contextNotes = [];
  if (ctx.isFreeHit) contextNotes.push('Free Hit delivery');
  if (ctx.milestoneReached === 50 || ctx.milestoneReached === 100) {
    contextNotes.push(`Milestone: ${ctx.batter} reaches ${ctx.batterRuns}!`);
  }
  if (ctx.isHatTrick) contextNotes.push(`HAT-TRICK by ${ctx.bowler}!`);
  if (ctx.partnershipRuns >= 30 && (ctx.batsmanRuns >= 4 || ctx.isWicket)) {
    contextNotes.push(`Partnership: ${ctx.partnershipRuns} runs`);
  }
  if (ctx.requiredRate != null && ctx.innings === 2) {
    contextNotes.push(`Req rate: ${ctx.requiredRate.toFixed(2)}`);
  }
  if (contextNotes.length > 0) {
    lines.push(contextNotes.join(' • '));
  }

  return {
    commentary: line1,
    commentaryLines: lines,
  };
}

function buildOverSummaryLine({ overNum, overRuns, overWickets, totalRuns, totalWickets, battingTeam, striker, strikerRuns, strikerBalls, nonStriker, nonStrikerRuns, nonStrikerBalls }) {
  return `End of Over ${overNum} (${overRuns} run${overRuns !== 1 ? 's' : ''}, ${overWickets} wkt${overWickets !== 1 ? 's' : ''}) — ${battingTeam} ${totalRuns}/${totalWickets} | ${striker} ${strikerRuns}(${strikerBalls}), ${nonStriker} ${nonStrikerRuns}(${nonStrikerBalls})`;
}

module.exports = {
  SHOT_DIRECTIONS,
  DELIVERY_LINES,
  DELIVERY_LENGTHS,
  EVENT_BANK,
  buildBallCommentaryLines,
  buildOverSummaryLine,
};
