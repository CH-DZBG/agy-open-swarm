(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.PixelSprites = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  function hexToRgb(hex) {
    const clean = String(hex || '#38bdf8').replace('#', '').trim();
    const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
    const n = parseInt(full, 16);
    if (!Number.isFinite(n)) return [56, 189, 248];
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function rgbToHex(r, g, b) {
    const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    return `#${c(r)}${c(g)}${c(b)}`;
  }

  function mixHex(hex, targetHex, ratio) {
    const a = hexToRgb(hex);
    const b = hexToRgb(targetHex);
    return rgbToHex(
      a[0] + (b[0] - a[0]) * ratio,
      a[1] + (b[1] - a[1]) * ratio,
      a[2] + (b[2] - a[2]) * ratio
    );
  }

  function makeBeePalette(baseColor = '#38bdf8') {
    return {
      '#': baseColor,
      'L': mixHex(baseColor, '#ffffff', 0.42),
      's': mixHex(baseColor, '#0b0e14', 0.36),
      'k': mixHex(baseColor, '#090b10', 0.72),
      'w': mixHex(baseColor, '#e0f2fe', 0.72),
      'W': '#f8fafc',
      'o': '#0f1117',
      'e': '#ffffff',
      'g': '#fde047',
      'G': '#f59e0b'
    };
  }

  const PALETTES = {
    queen: {
      '#': '#f59e0b',
      'L': '#fcd34d',
      's': '#b45309',
      'k': '#291a10',
      'w': '#bae6fd',
      'W': '#f0f9ff',
      'g': '#fef08a',
      'G': '#eab308',
      'c': '#fbbf24',
      'o': '#141413'
    },
    deepseek: {
      '#': '#4e6fff',
      'L': '#86a2ff',
      's': '#3450cf',
      'U': '#e5f0ff',
      'T': '#c7d6ff',
      'X': '#38bdf8',
      'o': '#141413'
    },
    gpt: {
      '#': '#d7dfef',
      'L': '#edf1fc',
      's': '#95a1c2',
      'T': '#a3a5d6',
      'X': '#818ab2',
      'm': '#b8badf',
      'o': '#1e1936',
      'b': '#7dd3fc'
    },
    claude: {
      '#': '#d97757',
      'L': '#e8a88e',
      's': '#bf684c',
      'o': '#141413'
    },
    gemini: {
      '#': '#947fd6',
      'L': '#b6a7e6',
      's': '#735eb5',
      'q': '#d9cff6',
      'o': '#141413'
    }
  };

  // ==================== 16x16 Sprite Matrices ====================
  // Extra headroom at rows 0-2 so Crown / Confetti / Dizzy stars fit cleanly without clipping

  // 1. Classic Queen Bee (Crown built-in; used when coordinator model is unknown or bee theme)
  const QUEEN_FRAMES = {
    workA: [
      '................',
      '......g.g.g.....',
      '......GcGcG.....',
      '....WW..L..WW...',
      '...WwW.LLL.WwW..',
      '....w.LLLLL.w...',
      '....LLk###k#L...',
      '...L#ok###k##s..',
      '...L#ok###k##ss.',
      '...###k###k###s.',
      '....s#k###k##s..',
      '.....sssssss....',
      '......k...k.....',
      '................',
      '................',
      '................'
    ],
    workB: [
      '................',
      '......g.g.g.....',
      '......ggggg.....',
      '.......LLL......',
      '......LLLLL.....',
      '...wLLk###k#Lw..',
      '..Ww#ok###k##wW.',
      '...w#ok###k##sw.',
      '...###k###k###s.',
      '....s#k###k##s..',
      '.....sssssss....',
      '......k...k.....',
      '................',
      '................',
      '................',
      '................'
    ],
    sleep: [
      '................',
      '................',
      '......g.g.g.....',
      '......GcGcG.....',
      '.......LLL......',
      '......LLLLL.....',
      '....LLk###k#L...',
      '...L##k###k##s..',
      '...Look###k##ss.',
      '...###k###k###s.',
      '....s#k###k##s..',
      '.....sssssss....',
      '................',
      '................',
      '................',
      '................'
    ],
    joy: [
      '......g.g.g.....',
      '......ggggg.....',
      '...WW..LLL..WW..',
      '..WwW.LLLLL.WwW.',
      '...w.LLk###k#L..',
      '....L#ok###k##s.',
      '...L##k###k##ss.',
      '...###k###k###s.',
      '....s#k###k##s..',
      '.....sssssss....',
      '.....k.....k....',
      '................',
      '................',
      '................',
      '................',
      '................'
    ]
  };

  // 2. Dynamic Colored Bee (Fallback for unrecognized models & Bee theme)
  const BEE_FRAMES = {
    workA: [
      '................',
      '................',
      '....WW.....WW...',
      '...WwW.....WwW..',
      '....w.LLLLL.w...',
      '.....L#####L....',
      '....L#k###k#s...',
      '...L#ok###k##s..',
      '...L#ok###k##ss.',
      '...###k###k###s.',
      '....s#k###k##s..',
      '.....sssssss....',
      '......k...k.....',
      '................',
      '................',
      '................'
    ],
    workB: [
      '................',
      '................',
      '................',
      '......LLLLL.....',
      '.....L#####L....',
      '...wL#k###k#sw..',
      '..Ww#ok###k##wW.',
      '...w#ok###k##sw.',
      '...###k###k###s.',
      '....s#k###k##s..',
      '.....sssssss....',
      '......k...k.....',
      '................',
      '................',
      '................',
      '................'
    ],
    sleep: [
      '................',
      '................',
      '................',
      '................',
      '......LLLLL.....',
      '.....L#####L....',
      '....L#k###k#s...',
      '...L##k###k##s..',
      '...Look###k##ss.',
      '...###k###k###s.',
      '....s#k###k##s..',
      '.....sssssss....',
      '................',
      '................',
      '................',
      '................'
    ],
    joy: [
      '................',
      '...WW.......WW..',
      '..WwW.LLLLL.WwW.',
      '...w.L#####L.w..',
      '....L#k###k#s...',
      '...L#ok###k##s..',
      '...###k###k###s.',
      '....s#k###k##s..',
      '.....sssssss....',
      '.....k.....k....',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................'
    ]
  };

  // 3. DeepSeek Blue Whale
  const WHALE_FRAMES = {
    workA: [
      '................',
      '................',
      '.......X.X......',
      '......X...X.....',
      '....LLLLLLL.....',
      '...L#######L.#..',
      '..##########.##.',
      '..##o#####o#.##.',
      '..##o#####o###s.',
      '..###UUUUU###s..',
      '.s##UUUUUUU##...',
      '...#UUUUUUU#....',
      '....sssssss.....',
      '................',
      '................',
      '................'
    ],
    workB: [
      '................',
      '................',
      '................',
      '................',
      '....LLLLLLL.....',
      '...L#######L..#.',
      '..##########..##',
      '..##o#####o#..##',
      '..##o#####o###s.',
      '..###UUUUU###s..',
      '.s##UUUUUUU##...',
      '...#UUUUUUU#....',
      '....sssssss.....',
      '................',
      '................',
      '................'
    ],
    sleep: [
      '................',
      '................',
      '................',
      '................',
      '................',
      '....LLLLLLL.....',
      '...L#######L..#.',
      '..##########..##',
      '..#oo####oo###s.',
      '..###UUUUU###s..',
      '.s##UUUUUUU##...',
      '...#UUUUUUU#....',
      '....sssssss.....',
      '................',
      '................',
      '................'
    ],
    joy: [
      '................',
      '......X...X.....',
      '....LLLLLLL.....',
      '...L#######L.#..',
      '..##########.##.',
      '..#o#o###o#o.##.',
      '..##o#####o###s.',
      '..###UUUUU###s..',
      '.s##UUUUUUU##...',
      '...#UUUUUUU#....',
      '....sssssss.....',
      '................',
      '................',
      '................',
      '................',
      '................'
    ]
  };

  // 4. GPT / OpenAI Silver Dragon
  const DRAGON_FRAMES = {
    workA: [
      '................',
      '................',
      '................',
      '...T.......T....',
      '....T.LLL.T.....',
      '...L#######L..T.',
      '..T#########T.T.',
      '..X#o#####o#X##.',
      '...#o#####o###s.',
      '...###mmm####s..',
      '..s#########s...',
      '...s#sssss#s....',
      '...s#.....#s....',
      '................',
      '................',
      '................'
    ],
    workB: [
      '................',
      '................',
      '................',
      '................',
      '...T.......T....',
      '....T.LLL.T.....',
      '...L#######L....',
      '..T#########T...',
      '..X#o#####o#X.T.',
      '...#o#####o###T.',
      '...###mmm####s..',
      '...#########s...',
      '...s#sssss#s....',
      '...s#.....#s....',
      '................',
      '................'
    ],
    sleep: [
      '................',
      '................',
      '................',
      '................',
      '................',
      '...T.......T....',
      '....T.LLL.T.....',
      '...L#######L....',
      '..T#########T...',
      '..Xoo####oo#X.T.',
      '...###mmm####s..',
      '...#########s...',
      '...sssssssss....',
      '................',
      '................',
      '................'
    ],
    joy: [
      '................',
      '................',
      '...T.......T....',
      '....T.LLL.T.....',
      '...L#######L..T.',
      '.TT#########TT..',
      '..X#o#####o#X#..',
      '...###mmm####s..',
      '...#########s...',
      '...s#sssss#s....',
      '..s#.......#s...',
      '................',
      '................',
      '................',
      '................',
      '................'
    ]
  };

  // 5. Claude Warm Terracotta Clawd
  const CLAUDE_FRAMES = {
    workA: [
      '................',
      '................',
      '................',
      '................',
      '...LLLLLLLLLL...',
      '...##########...',
      '.s.#o######o#.s.',
      '..##o######o##..',
      '...##########...',
      '...##########...',
      '...s########s...',
      '....#.#..#.#....',
      '....s.s..s.s....',
      '................',
      '................',
      '................'
    ],
    workB: [
      '................',
      '................',
      '................',
      '................',
      '................',
      '...LLLLLLLLLL...',
      '...##########...',
      '...#o######o#...',
      '...#o######o#...',
      '..############..',
      '.s############s.',
      '...##########...',
      '....#.#..#.#....',
      '....s.s..s.s....',
      '................',
      '................'
    ],
    sleep: [
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '...LLLLLLLLLL...',
      '...##########...',
      '...oo######oo...',
      '..############..',
      '.s############s.',
      '...##########...',
      '....s.s..s.s....',
      '................',
      '................',
      '................'
    ],
    joy: [
      '................',
      '................',
      '................',
      '.s.LLLLLLLLLL.s.',
      '..############..',
      '...#o######o#...',
      '...##########...',
      '...##########...',
      '...s########s...',
      '...#.#....#.#...',
      '...s.s....s.s...',
      '................',
      '................',
      '................',
      '................',
      '................'
    ]
  };

  // 6. Gemini Lavender Cat
  const GEMINI_FRAMES = {
    workA: [
      '................',
      '................',
      '................',
      '...L........L...',
      '...##......##.s.',
      '...##########.s.',
      '...#o######o#s..',
      '...#o######o#...',
      '...####qq####...',
      '...##########...',
      '...s########s...',
      '....#.#..#.#....',
      '....s.s..s.s....',
      '................',
      '................',
      '................'
    ],
    workB: [
      '................',
      '................',
      '................',
      '................',
      '...L........L...',
      '...##......##...',
      '...##########...',
      '...#o######o#...',
      '...#o######o#.s.',
      '...####qq####.s.',
      '...##########s..',
      '...s########s...',
      '....#.#..#.#....',
      '....s.s..s.s....',
      '................',
      '................'
    ],
    sleep: [
      '................',
      '................',
      '................',
      '................',
      '................',
      '...L........L...',
      '...##......##...',
      '...##########...',
      '...oo######oo...',
      '...####qq####s..',
      '...##########s..',
      '...ssssssssss...',
      '................',
      '................',
      '................',
      '................'
    ],
    joy: [
      '................',
      '................',
      '...L........L...',
      '...##......##.s.',
      '...##########.s.',
      '...#o######o#s..',
      '...####qq####...',
      '...##########...',
      '...s########s...',
      '...#.#....#.#...',
      '...s.s....s.s...',
      '................',
      '................',
      '................',
      '................',
      '................'
    ]
  };

  // Dizzy eye coordinates [leftEyeCenterX, rightEyeCenterX, eyeCenterY] in 16x16 grid
  const EYE_ANCHORS = {
    queen: { lx: 5.5, rx: 10.0, y: 7.5 },
    bee: { lx: 5.5, rx: 10.0, y: 7.5 },
    deepseek: { lx: 4.5, rx: 10.5, y: 7.5 },
    gpt: { lx: 4.5, rx: 10.5, y: 8.0 },
    claude: { lx: 4.5, rx: 10.5, y: 7.5 },
    gemini: { lx: 4.5, rx: 10.5, y: 7.5 }
  };

  // Crown anchor row per sprite kind (for crowned coordinator mascots)
  const CROWN_TOP_Y = {
    deepseek: 1.5,
    gpt: 1.0,
    claude: 2.0,
    gemini: 1.0,
    bee: 1.0
  };

  function resolveSpriteKind(family, theme = 'mixed') {
    if (family === 'queen' || family === 'coordinator') return 'queen';
    if (theme === 'bees') return 'bee';
    if (['deepseek', 'gpt', 'claude', 'gemini'].includes(family)) return family;
    return 'bee';
  }

  function getFrameSet(kind) {
    switch (kind) {
      case 'queen': return QUEEN_FRAMES;
      case 'deepseek': return WHALE_FRAMES;
      case 'gpt': return DRAGON_FRAMES;
      case 'claude': return CLAUDE_FRAMES;
      case 'gemini': return GEMINI_FRAMES;
      default: return BEE_FRAMES;
    }
  }

  function pickFrame(kind, status, tick) {
    const frames = getFrameSet(kind);
    const isWorking = status === 'working' || status === 'running' || status === 'queued';
    const isWaiting = status === 'waiting' || status === 'paused' || status === 'idle' || status === 'stopped' || status === 'pending';
    const isError = status === 'error' || status === 'stalled' || status === 'failed';
    const isDone = status === 'done' || status === 'completed';

    if (isError) {
      // Dizzy wobble left-right
      const wobble = [-0.8, 0, 0.8, 0][tick % 4];
      return { grid: frames.workB, dx: wobble, dy: 0, mode: 'dizzy' };
    }
    if (isDone) {
      // Cheerful bounce / jump cycle
      const hop = [0, -1.6, -2.4, -1.0, 0, 0][tick % 6];
      const useJoy = tick % 6 >= 1 && tick % 6 <= 3;
      return { grid: useJoy ? frames.joy : frames.workA, dx: 0, dy: hop, mode: 'joy' };
    }
    if (isWaiting) {
      // Peaceful sleeping breath
      const breath = tick % 10 < 5 ? 0 : 0.6;
      return { grid: frames.sleep, dx: 0, dy: breath, mode: 'sleep' };
    }
    if (isWorking) {
      return {
        grid: tick % 2 === 0 ? frames.workA : frames.workB,
        dx: 0,
        dy: tick % 4 < 2 ? -0.8 : 0,
        mode: 'work'
      };
    }
    return { grid: frames.workB, dx: 0, dy: 0, mode: 'idle' };
  }

  function drawCrown(ctx, ox, oy, cell, kind, tick) {
    if (kind === 'queen') return; // queen already has crown in its pixel grid
    const topY = (CROWN_TOP_Y[kind] ?? 1.5);
    const sparkle = tick % 4 < 2;
    const c1 = sparkle ? '#fef08a' : '#fde047';
    const c2 = '#f59e0b';
    const c3 = '#ca8a04';
    const px = (cx, cy, w, h, col) => {
      ctx.fillStyle = col;
      ctx.fillRect(Math.floor(ox + cx * cell), Math.floor(oy + cy * cell), Math.ceil(w * cell), Math.ceil(h * cell));
    };
    // 3-point pixel crown centered around x=5..10
    px(5, topY, 1, 1, c1);
    px(7.5, topY - 0.5, 1, 1.5, '#fffbeb');
    px(10, topY, 1, 1, c1);
    px(5, topY + 1, 6, 1, c2);
    px(5.5, topY + 2, 5, 0.8, c3);
  }

  function drawDizzySpiralEyes(ctx, ox, oy, cell, kind, tick) {
    const anchor = EYE_ANCHORS[kind] || EYE_ANCHORS.claude;
    const phase = tick % 4;
    // 4-step clockwise orbiting pupil offset around 3x3 ring
    const orbit = [
      [-0.7, -0.7],
      [0.7, -0.7],
      [0.7, 0.7],
      [-0.7, 0.7]
    ];
    const [odx, ody] = orbit[phase];
    const [odx2, ody2] = orbit[(phase + 2) % 4];

    const drawOneSpiral = (cx, cy) => {
      // Bright circular sclera backdrop (3x3 pixel ring)
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(Math.floor(ox + (cx - 1.3) * cell), Math.floor(oy + (cy - 1.3) * cell), Math.ceil(2.6 * cell), Math.ceil(2.6 * cell));
      // Inner swirl dark ring
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(Math.floor(ox + (cx - 0.9) * cell), Math.floor(oy + (cy - 0.9) * cell), Math.ceil(1.8 * cell), Math.ceil(1.8 * cell));
      // White center dot
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(Math.floor(ox + (cx - 0.4) * cell), Math.floor(oy + (cy - 0.4) * cell), Math.ceil(0.8 * cell), Math.ceil(0.8 * cell));
      // Rotating spiral dots
      ctx.fillStyle = '#ef4444';
      ctx.fillRect(Math.floor(ox + (cx + odx - 0.4) * cell), Math.floor(oy + (cy + ody - 0.4) * cell), Math.ceil(0.9 * cell), Math.ceil(0.9 * cell));
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(Math.floor(ox + (cx + odx2 - 0.35) * cell), Math.floor(oy + (cy + ody2 - 0.35) * cell), Math.ceil(0.8 * cell), Math.ceil(0.8 * cell));
    };

    drawOneSpiral(anchor.lx, anchor.y);
    drawOneSpiral(anchor.rx, anchor.y);
  }

  function drawOverlay(ctx, ox, oy, cell, kind, mode, status, activity, tick) {
    // 1. Failed / Stalled -> Rotating Spiral Eyes + Orbiting Dizzy Stars
    if (mode === 'dizzy') {
      drawDizzySpiralEyes(ctx, ox, oy, cell, kind, tick);
      const starX1 = 3 + ((tick * 2) % 10);
      const starX2 = 13 - ((tick * 2) % 10);
      ctx.fillStyle = status === 'stalled' ? '#facc15' : '#f87171';
      ctx.fillRect(Math.floor(ox + starX1 * cell), Math.floor(oy + 1 * cell), Math.ceil(cell * 1.1), Math.ceil(cell * 1.1));
      ctx.fillStyle = '#fef08a';
      ctx.fillRect(Math.floor(ox + starX2 * cell), Math.floor(oy + 1.8 * cell), Math.ceil(cell * 0.9), Math.ceil(cell * 0.9));
      return;
    }

    // 2. Waiting / Idle -> Sleeping animated floating "z" -> "zZ"
    if (mode === 'sleep') {
      const step = tick % 8;
      const lift = step * 0.28;
      ctx.fillStyle = 'rgba(148, 163, 184, 0.92)';
      // Small z
      const zx = ox + 11.2 * cell;
      const zy = oy + (3.6 - lift) * cell;
      ctx.fillRect(zx, zy, cell * 1.8, cell * 0.55);
      ctx.fillRect(zx + cell * 0.65, zy + cell * 0.55, cell * 0.6, cell * 0.55);
      ctx.fillRect(zx, zy + cell * 1.1, cell * 1.8, cell * 0.55);
      // Bigger Z appears on second half of cycle
      if (step >= 3) {
        ctx.fillStyle = 'rgba(203, 213, 225, 0.85)';
        const bx = ox + 12.6 * cell;
        const by = oy + (2.0 - lift * 0.8) * cell;
        ctx.fillRect(bx, by, cell * 2.4, cell * 0.65);
        ctx.fillRect(bx + cell * 0.85, by + cell * 0.65, cell * 0.75, cell * 0.65);
        ctx.fillRect(bx, by + cell * 1.3, cell * 2.4, cell * 0.65);
      }
      return;
    }

    // 3. Done / Completed -> Cheerful bouncing confetti & golden sparkles
    if (mode === 'joy') {
      const p = tick % 6;
      const confetti = [
        { x: 1.5, y: 2.2 - (p % 3) * 0.6, col: '#4ade80' },
        { x: 13.5, y: 1.8 - ((p + 1) % 3) * 0.6, col: '#fde047' },
        { x: 3.0, y: 0.8 + (p % 2) * 0.5, col: '#38bdf8' },
        { x: 12.2, y: 3.4 - (p % 2) * 0.7, col: '#f472b6' }
      ];
      for (const cf of confetti) {
        ctx.fillStyle = cf.col;
        ctx.fillRect(Math.floor(ox + cf.x * cell), Math.floor(oy + cf.y * cell), Math.ceil(cell * 1.0), Math.ceil(cell * 1.0));
      }
      return;
    }

    // 4. Working + Thinking -> Thinking light dots
    if (mode === 'work' && activity === 'thinking') {
      const phase = tick % 3;
      ctx.fillStyle = '#fde047';
      ctx.fillRect(ox + (11.5 + phase) * cell, oy + 1.0 * cell, cell, cell);
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(ox + (13.0 - phase * 0.5) * cell, oy + 2.2 * cell, cell * 0.9, cell * 0.9);
    }
  }

  function drawSprite(ctx, x, y, size, opts = {}, tick = 0) {
    const family = opts.family || 'bee';
    const theme = opts.theme || 'mixed';
    const status = opts.status || 'waiting';
    const activity = opts.activity || '';
    const color = opts.color || '#38bdf8';
    const crowned = Boolean(opts.crowned);

    // If theme is 'bees' and this is coordinator, show classic queen bee;
    // otherwise resolve mascot by model family (deepseek/gpt/claude/gemini -> mascot, unknown -> bee)
    let kind = resolveSpriteKind(family, theme);
    if (crowned && theme === 'bees') {
      kind = 'queen';
    }

    const pal = kind === 'bee' ? makeBeePalette(color) : PALETTES[kind];
    const { grid, dx, dy, mode } = pickFrame(kind, status, tick);

    const cols = 16;
    const rows = 16;
    const cell = Math.max(1, size / cols);
    const totalW = cols * cell;
    const totalH = rows * cell;
    const ox = x + (size - totalW) / 2 + dx * (cell * 0.5);
    const oy = y + (size - totalH) / 2 + dy * (cell * 0.5);

    ctx.save();
    ctx.imageSmoothingEnabled = false;
    if (status === 'killed') {
      ctx.globalAlpha = 0.35;
    }

    for (let r = 0; r < grid.length; r++) {
      const row = grid[r];
      for (let c = 0; c < row.length; c++) {
        const ch = row[c];
        if (ch === '.' || ch === ' ') continue;
        const fill = pal[ch];
        if (!fill) continue;
        ctx.fillStyle = fill;
        ctx.fillRect(
          Math.floor(ox + c * cell),
          Math.floor(oy + r * cell),
          Math.ceil(cell),
          Math.ceil(cell)
        );
      }
    }

    if (crowned) {
      drawCrown(ctx, ox, oy, cell, kind, tick);
    }
    drawOverlay(ctx, ox, oy, cell, kind, mode, status, activity, tick);
    ctx.restore();
  }

  let animRunning = false;
  let globalTick = 0;
  let lastTickMs = 0;
  const customHooks = new Set();

  function renderCanvasElements(tick) {
    if (typeof document === 'undefined') return;
    const nodes = document.querySelectorAll('canvas.px-sprite');
    for (let i = 0; i < nodes.length; i++) {
      const cv = nodes[i];
      if (!cv.isConnected || cv.offsetParent === null) continue;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssSize = Number(cv.dataset.size) || cv.clientWidth || 32;
      const targetPx = Math.round(cssSize * dpr);
      if (cv.width !== targetPx || cv.height !== targetPx) {
        cv.width = targetPx;
        cv.height = targetPx;
      }
      const ctx = cv.getContext('2d');
      if (!ctx) continue;
      ctx.clearRect(0, 0, cv.width, cv.height);
      const seed = Number(cv.dataset.seed) || i;
      drawSprite(
        ctx,
        0,
        0,
        cv.width,
        {
          family: cv.dataset.family || 'bee',
          theme: cv.dataset.theme || 'mixed',
          status: cv.dataset.status || 'waiting',
          activity: cv.dataset.activity || '',
          color: cv.dataset.color || '#38bdf8',
          crowned: cv.dataset.crowned === '1'
        },
        tick + seed
      );
    }
  }

  function loop(now) {
    if (!animRunning) return;
    if (now - lastTickMs >= 140) {
      lastTickMs = now;
      globalTick += 1;
      renderCanvasElements(globalTick);
      for (const fn of customHooks) {
        try { fn(globalTick); } catch {}
      }
    }
    requestAnimationFrame(loop);
  }

  function startAnimation() {
    if (animRunning || typeof requestAnimationFrame === 'undefined') return;
    animRunning = true;
    lastTickMs = 0;
    requestAnimationFrame(loop);
  }

  function onTick(fn) {
    if (typeof fn === 'function') customHooks.add(fn);
    return () => customHooks.delete(fn);
  }

  function getFamilyLabel(family, crowned = false) {
    const prefix = crowned ? '👑 ' : '';
    switch (family) {
      case 'queen':
      case 'coordinator':
        return '👑 皇冠蜂王';
      case 'deepseek':
        return `${prefix}DeepSeek 蓝鲸`;
      case 'gpt':
        return `${prefix}GPT 银白小龙`;
      case 'claude':
        return `${prefix}Claude 橘怪`;
      case 'gemini':
        return `${prefix}Gemini 紫猫`;
      default:
        return `${prefix}经典小蜜蜂`;
    }
  }

  return {
    drawSprite,
    resolveSpriteKind,
    pickFrame,
    makeBeePalette,
    getFamilyLabel,
    renderCanvasElements,
    startAnimation,
    onTick,
    getTick: () => globalTick
  };
});
