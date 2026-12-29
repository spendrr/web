// Suggested @handle for a wallet: the colour of its animal's coat and the animal itself ("azure-fox" is a blue fox,
// avatarAnimals.ts). Both come from the same seed as the picture, so the name reads off it and the pair never drifts
// apart; a suggested name that does not match the picture next to it is one more cue that something is off.
//
// Pools: 11 coats x 24 words x 41 animals = 10 824 bare names, over a million with the two digit suffix. A wallet
// always lands on one coat and one animal, so its own pool is 24 bare names.
//
// Budget: the longest adjective (8) + "-" + the longest animal (8) + "-12" is exactly the 20 character limit of a
// handle. The tests enforce it.
//
// Every word is the colour or something people know by it, belongs to one coat only and is no animal ("canary-wolf").
import { animalLook, type Animal } from "./avatarAnimals";
import type { Coat } from "./animalColours";

export const COAT_WORDS: Record<Coat, readonly string[]> = {
  white: ["snowy", "ivory", "frosty", "icy", "pearl", "white", "arctic", "polar", "milky", "chalky", "cloud", "cotton", "pale", "lily", "opal", "marble", "vanilla", "birch", "powder", "glacier", "winter", "linen", "crystal", "moonlit"],
  night: ["midnight", "onyx", "coal", "ebony", "shadow", "obsidian", "inky", "jet", "carbon", "noir", "dark", "charcoal", "eclipse", "nocturne", "night", "black", "umbra", "gothic", "starry", "sooty", "licorice", "stealth", "basalt", "espresso"],
  red: ["ruby", "cherry", "scarlet", "crimson", "rusty", "poppy", "fiery", "ember", "garnet", "carmine", "brick", "cinder", "lava", "cayenne", "paprika", "flame", "blazing", "claret", "russet", "maroon", "merlot", "burgundy", "rowan", "chili"],
  orange: ["amber", "tangy", "copper", "ginger", "mango", "citrus", "toasty", "sunset", "apricot", "autumn", "bronze", "marigold", "papaya", "cinnamon", "sandy", "clay", "maple", "sienna", "tawny", "henna", "caramel", "peachy", "pumpkin", "nectar"],
  yellow: ["golden", "sunny", "lemon", "honey", "saffron", "straw", "canola", "butter", "bright", "sunlit", "maize", "gilded", "pollen", "glowing", "brassy", "mustard", "ochre", "wheat", "topaz", "solar", "citrine", "sunbeam", "harvest", "radiant"],
  green: ["mossy", "minty", "leafy", "jade", "olive", "fern", "forest", "lime", "clover", "pine", "sage", "emerald", "grassy", "verdant", "spruce", "willow", "basil", "matcha", "ivy", "herbal", "jungle", "meadow", "cedar", "laurel"],
  cyan: ["aqua", "teal", "lagoon", "ocean", "tidal", "breezy", "reef", "wavy", "atoll", "pool", "surf", "cyan", "coastal", "splash", "brook", "harbor", "drift", "cove", "riptide", "marine", "seafoam", "island", "river", "tropic"],
  blue: ["cobalt", "azure", "denim", "sapphire", "royal", "blue", "azurite", "marina", "sky", "bluebell", "nordic", "regal", "lapis", "cerulean", "indigo", "navy", "electric", "alpine", "atlantic", "horizon", "skyline", "baltic", "danube", "delft"],
  violet: ["violet", "lilac", "plum", "mauve", "orchid", "grape", "twilight", "mystic", "damson", "dusk", "cosmic", "crocus", "hyacinth", "wisteria", "iris", "lavender", "heather", "thistle", "mulberry", "galaxy", "amethyst", "nebula", "astral", "purple"],
  pink: ["rosy", "blush", "candy", "petal", "rose", "peony", "coral", "tulip", "camellia", "magenta", "pink", "berry", "cerise", "fuchsia", "sorbet", "blossom", "sakura", "dahlia", "azalea", "lotus", "hibiscus", "begonia", "neon", "rhubarb"],
  grey: ["silver", "ashen", "misty", "stormy", "cloudy", "smoky", "foggy", "slate", "steel", "pewter", "granite", "iron", "pebble", "stone", "flint", "graphite", "grey", "nickel", "chrome", "titanium", "thunder", "lunar", "platinum", "hazy"],
};

// An animal is called by its own name; only the ones over 8 letters are shortened.
const SHORT: Partial<Record<Animal, string>> = { dobermann: "doberman", jellyfish: "jelly", crocodile: "croc" };
export const animalWord = (animal: Animal): string => SHORT[animal] ?? animal;

// Same idea as handle.ts: display-grade hashing, not a security primitive.
function hash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 2246822507);
  h ^= h >>> 13;
  return h >>> 0;
}

// How many suggestions a person can page through before the picker wraps round; also the
// number of bare names before a two-digit suffix is added (for a name that is taken).
export const BARE_ATTEMPTS = 5;

// Attempt n only changes the word for the coat, so every attempt still matches the picture. The bare attempts are
// five different words; after them a two-digit suffix is added.
export function animalHandle(seed: string, attempt = 0): string {
  const n = Math.max(0, Math.floor(attempt));
  const { animal, coat } = animalLook(seed);
  const words = COAT_WORDS[coat];
  // A step coprime to the 24 words walks through all of them without a repeat.
  const step = [1, 5, 7, 11, 13, 17, 19, 23][hash(`${seed}|step`) % 8];
  const bare = `${words[(hash(`${seed}|word`) + n * step) % words.length]}-${animalWord(animal)}`;
  if (n < BARE_ATTEMPTS) return bare;
  return `${bare}-${String(hash(`${seed}|digits|${n}`) % 100).padStart(2, "0")}`;
}
