import fs from "node:fs";
import path from "node:path";

export type ModelArchetype = "quadruped" | "avian" | "aquatic" | "biped" | "prop" | "mecha";

export interface ArchetypeRoute {
  archetype: ModelArchetype;
  templatePath: string;
  templateLabel: string;
  adaptationChecklist: string[];
}

const MECHA_RE =
  /(机甲|高达|机器人|机械战士|赛博战士|机兵|泰坦|战甲|机器人公仔|mecha|gundam|mech\b|robot|android|cyborg|exosuit|automaton)/i;

const PROP_RE =
  /(台灯|灯笼|路灯|提灯|椅子|扶手椅|桌子|茶几|花瓶|陶罐|茶壶|茶盏|奖杯|宝箱|木箱|宝剑|长剑|盾牌|武器|魔杖|吉他|相机|音响|汽车|跑车|飞船|战舰|火箭|房子|小屋|亭子|塔|城堡|书架|家具|器皿|道具|饰品|皇冠|王冠|头盔|头骨|lantern|lamp|chair|table|vase|teapot|trophy|chest|sword|shield|wand|guitar|camera|speaker|car|spaceship|rocket|house|pavilion|tower|castle|furniture|prop|artifact|relic|weapon|vehicle|architecture|building)/i;

const BIPED_OVERRIDE_RE =
  /(拟人|人形|直立|站立公仔|穿衣|手办公仔|人物|女孩|男孩|少年|少女|宇航员|战士|骑士|法师|公仔|人偶|humanoid|anthro|biped|chibi\s*doll|plush\s*doll|astronaut|girl|boy|knight|character)/i;

const AVIAN_RE =
  /(凤凰|凤|朱雀|鸟|鹰|老鹰|猫头鹰|天鹅|仙鹤|白鹤|鹦鹉|企鹅|鸽子|乌鸦|孔雀|飞龙|翼龙|天马|翅膀|飞禽|phoenix|bird|eagle|hawk|owl|swan|crane|parrot|penguin|peacock|raven|pigeon|dragon|griffin|wyvern)/i;

const AQUATIC_RE =
  /(海豚|鲸|鲸鱼|鲨鱼|鱼|锦鲤|金鱼|海龟|水母|章鱼|海豹|海狮|水生|dolphin|whale|shark|koi|goldfish|fish|turtle|octopus|jellyfish|seal)/i;

const QUADRUPED_RE =
  /(兔|兔子|小兔|猫|小猫|狗|小狗|柯基|柴犬|狐|狐狸|狼|鹿|梅花鹿|麋鹿|马|独角兽|虎|老虎|狮|狮子|熊|熊猫|羊|小羊|猪|松鼠|仓鼠|刺猬|浣熊|水豚|卡皮巴拉|象|大象|恐龙|霸王龙|麒麟|白泽|四足|动物|bunny|rabbit|cat|kitten|dog|puppy|corgi|fox|wolf|deer|horse|unicorn|tiger|lion|bear|panda|sheep|pig|squirrel|hamster|hedgehog|raccoon|capybara|elephant|dinosaur|quadruped|animal)/i;

/**
 * Deterministic, zero-latency Archetype Router.
 *
 * Classifies natural-language requests into the authentic anatomical body plan
 * (`quadruped`, `avian`, `aquatic`, or `biped`) and loads ONLY the matching
 * visually-verified Golden Template so even low-thinking LLMs craft refined,
 * properly rigged 3D animals instead of defaulting to humanoid dolls.
 */
export function routeArchetypeFromPrompt(
  prompt: string,
  cwd = process.cwd(),
  override?: ModelArchetype,
): ArchetypeRoute {
  const text = prompt.trim();

  let archetype: ModelArchetype;
  if (override) {
    archetype = override;
  } else if (MECHA_RE.test(text)) {
    archetype = "mecha";
  } else if (BIPED_OVERRIDE_RE.test(text)) {
    archetype = "biped";
  } else if (AVIAN_RE.test(text)) {
    archetype = "avian";
  } else if (AQUATIC_RE.test(text)) {
    archetype = "aquatic";
  } else if (QUADRUPED_RE.test(text)) {
    archetype = "quadruped";
  } else if (PROP_RE.test(text)) {
    archetype = "prop";
  } else {
    archetype = "biped";
  }

  if (archetype === "mecha") {
    return {
      archetype,
      templatePath: path.resolve(cwd, "sculta/templates/mecha-robot.sculta"),
      templateLabel: "Articulated 15-Joint Hard-Surface Mecha Golden Template (beveled armor, visor, thruster pack)",
      adaptationChecklist: [
        "Keep `# @archetype mecha` with crisp beveled hard-surface armor plates (`box`/`cyl`/`extrude2d` + `bevel`), symmetric A-Pose, 15 articulated joints (`# @joint`), and flat grounded mecha feet strictly at `z = 0`.",
        "Use high-contrast industrial materials: matte ceramic/painted armor plates + metallic graphite inner joints + glossy glowing cyan/amber visor (`eye_gloss` / `optic_*`).",
        "Keep ALL helmet/visor/antenna/ear-pod parts bound to `head`; keep left/right arms and legs as separate named parts (never `mirror(\"x\")` on movable limbs).",
      ],
    };
  }

  if (archetype === "prop") {
    return {
      archetype,
      templatePath: path.resolve(cwd, "sculta/templates/prop-object.sculta"),
      templateLabel: "Hard-Surface Stylized Prop / Architecture Golden Template (beveled crisp forms, grounded base)",
      adaptationChecklist: [
        "CRITICAL: Keep `# @archetype prop` — do NOT add humanoid limbs, eyes, or A-Pose character anatomy! Focus 100% on authentic hard-surface product/architectural silhouette, beveled edges, structural joints, and grounded base strictly at `z = 0`.",
        "Declare lightweight showcase joints `# @joint hips 0 0 0.06` (base) and `# @joint chest 0 0 <midZ>` (main body) and `# @bind` every exported part cleanly so studio turntable & showcase animations stay cohesive.",
        "Combine `revolve`, `extrude2d`, `bevel`, `sweep`, and `tube` with 3-5 contrasting PBR materials (e.g. brushed brass, dark bronze, frosted amber glass, ceramic, lacquered wood).",
      ],
    };
  }

  if (archetype === "quadruped") {
    return {
      archetype,
      templatePath: path.resolve(cwd, "sculta/templates/quadruped-animal.sculta"),
      templateLabel: "Organic Clay-Fused Quadruped Golden Template (remesh torso/head, bent ears, gradient vcolor)",
      adaptationChecklist: [
        "CRITICAL: Keep this natural FOUR-LEGGED HORIZONTAL posture (`# @archetype quadruped`, spine along `-Y` front to `+Y` rear, 4 sculpted paws flat on `z = 0`). NEVER turn it into a standing humanoid biped!",
        "Preserve the organic clay-fused sculpting workflow: fuse cranium+cheeks+snout into one seamless `head_main` via `remesh(voxel_size=0.010)`, fuse chest+waist+haunch into `torso_body` via `remesh(voxel_size=0.014)`, bend ears/tails via `deform(\"bend\", ...)`, and bake fur gradients via `vcolor(..., ao=0.16) | mat(..., color=(1.0, 1.0, 1.0))`.",
        "Adapt proportions & signature features to the exact requested species (e.g. for a rabbit/bunny: much longer bent upright or lopped ears `left_ear`/`right_ear`, plump shorter rounded muzzle, compact fluffy cotton puff tail, soft white/cream fur + pink inner ears; for a cat: sleeker body, curved pointed ears, long curved S-tail; for a corgi/shiba: fuller cheeks, sturdy tapered legs, curled tail; for a deer: slender legs, branched antlers bound to `head`).",
        "Keep ALL facial parts (`head_main`, `nose_gloss`, `eye_*`, `eye_catch_*`, `brow_*`, horns/antlers) bound to `head`; keep `left_ear`/`right_ear` separate and bound to `left_ear`/`right_ear`; keep all 4 legs separate (`front_left_leg`..`rear_right_leg`); keep tail bound to `tail`.",
      ],
    };
  }

  if (archetype === "avian") {
    return {
      archetype,
      templatePath: path.resolve(cwd, "sculta/templates/avian-creature.sculta"),
      templateLabel: "Avian Winged Creature Golden Template (3-layer swept wings, perch, flowing tail)",
      adaptationChecklist: [
        "Keep `# @archetype avian` with streamlined forward-tilted torso, graceful S-neck, separable multi-layer swept `left_wing_*` / `right_wing_*`, flowing tail plumes, and talons firmly gripping a grounded perch/base at `z = 0`.",
        "Adapt colors, wing sweep/layers, crest/plumes, beak curvature, and tail ribbons to match the requested bird or mythical winged beast (e.g. phoenix: crimson/orange/gold flame plumes; owl: round facial disc, ear tufts, compact tucked or spread wings; swan/crane: extra-graceful long white S-neck).",
        "Keep left & right wings as SEPARATE named parts (`left_wing_*` -> `left_shoulder`, `right_wing_*` -> `right_shoulder`) so Flap & Soar animations move both wings smoothly; keep beak/eyes/crest bound to `head`.",
      ],
    };
  }

  if (archetype === "aquatic") {
    return {
      archetype,
      templatePath: path.resolve(cwd, "sculta/templates/aquatic-creature.sculta"),
      templateLabel: "Aquatic Creature Golden Template (revolved streamlined body, fins, fluke, wave base)",
      adaptationChecklist: [
        "Keep `# @archetype aquatic` with sleek revolved/swept streamlined body facing `-Y`, separable `left_fin`/`right_fin` bound to `left_shoulder`/`right_shoulder`, tail fluke bound to `tail`, and grounded pedestal strictly at `z = 0`.",
        "Adapt body silhouette, fin shapes, rostrum/snout, barbels/scales, and color markings to the requested marine creature (e.g. koi fish: orange/white/black calico patches + flowing ribbon fins; whale: broad rounded head + grooved belly; shark: tall dorsal fin + crescent tail).",
      ],
    };
  }

  return {
    archetype: "biped",
    templatePath: path.resolve(cwd, "sculta/plush-doll.sculta"),
    templateLabel: "Biped 15-Joint A-Pose Character Golden Template",
    adaptationChecklist: [
      "Keep `# @archetype biped` with symmetric A-Pose, 15 joints (`# @joint`), transition spheres at shoulders/elbows/hips/knees, feet strictly at `z = 0`, and `group(\"char/<part>\")` naming.",
      "Customize head/face, ears/hair/hat, outfit silhouette, props, and cohesive 4-6 material palette to match the user's character request.",
    ],
  };
}

export function readArchetypeTemplateSource(route: ArchetypeRoute): string {
  if (!fs.existsSync(route.templatePath)) return "";
  return fs.readFileSync(route.templatePath, "utf8");
}
