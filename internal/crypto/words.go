package crypto

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

const FingerprintWordCount = 8

// Words is the exact 256-word list from lib/enroll-words.mjs (one word per hash byte).
var Words = [256]string{
	"amber", "anchor", "apple", "arrow", "aspen", "atlas", "autumn", "badge",
	"baker", "banjo", "barn", "basil", "beach", "beacon", "bear", "berry",
	"birch", "bison", "blade", "bloom", "boat", "bolt", "bonus", "brass",
	"bread", "brick", "bridge", "brook", "brush", "cabin", "cactus", "cairn",
	"camel", "candle", "canoe", "canyon", "cargo", "cedar", "chalk", "charm",
	"cherry", "chess", "chime", "cider", "cliff", "clock", "cloud", "clover",
	"cobalt", "comet", "coral", "cotton", "crane", "crater", "creek", "crest",
	"crown", "crystal", "daisy", "dawn", "delta", "desert", "dingo", "dolphin",
	"dove", "dragon", "drift", "drum", "eagle", "earth", "echo", "elm",
	"ember", "engine", "falcon", "fern", "ferry", "field", "finch", "fjord",
	"flame", "flint", "flute", "forest", "fossil", "fox", "frost", "galaxy",
	"garden", "garlic", "gecko", "ginger", "glacier", "globe", "goose", "grain",
	"granite", "grape", "gravel", "grove", "gull", "hammer", "harbor", "hazel",
	"heron", "hill", "honey", "horizon", "hound", "iceberg", "igloo", "indigo",
	"iron", "island", "ivory", "jackal", "jade", "jasmine", "jelly", "jungle",
	"kayak", "kernel", "kettle", "kite", "koala", "lagoon", "lake", "lantern",
	"lark", "laurel", "lemon", "lilac", "linen", "lion", "lotus", "lunar",
	"lynx", "magnet", "mango", "maple", "marble", "meadow", "melon", "mint",
	"mirror", "moss", "mountain", "nectar", "needle", "nest", "nutmeg", "oak",
	"oasis", "ocean", "olive", "onyx", "orbit", "orchid", "otter", "owl",
	"oyster", "paddle", "panda", "papaya", "pearl", "pebble", "pepper", "pigeon",
	"pine", "planet", "plum", "polar", "pond", "poppy", "prairie", "puffin",
	"pumpkin", "quail", "quartz", "quill", "rabbit", "raven", "reef", "ribbon",
	"river", "robin", "rocket", "saddle", "saffron", "sage", "salmon", "sand",
	"scarlet", "sequoia", "shadow", "shell", "silver", "sketch", "slate", "snow",
	"sparrow", "spruce", "squirrel", "star", "stone", "storm", "summit", "sunset",
	"swan", "tango", "thistle", "thunder", "tiger", "timber", "topaz", "tulip",
	"tundra", "turtle", "valley", "velvet", "violet", "walnut", "willow", "winter",
	"wolf", "yarrow", "zebra", "zephyr", "acorn", "bamboo", "bluff", "bobcat",
	"canary", "cheetah", "clam", "cocoa", "cricket", "dune", "elk", "fable",
	"gazelle", "harvest", "ibis", "juniper", "kiwi", "lava", "lupine", "mesa",
	"moose", "nettle", "opal", "osprey", "reed", "sable", "tern", "umber",
}

// FingerprintHash returns the lowercase SHA-256 hex digest of a raw public key.
func FingerprintHash(publicRaw []byte) string {
	sum := sha256.Sum256(publicRaw)
	return hex.EncodeToString(sum[:])
}

// FingerprintWords maps the first 8 bytes of a hex hash to 8 hyphenated words.
func FingerprintWords(hashHex string) (string, error) {
	b, err := hex.DecodeString(hashHex)
	if err != nil || len(b) < FingerprintWordCount {
		return "", err
	}
	parts := make([]string, FingerprintWordCount)
	for i := 0; i < FingerprintWordCount; i++ {
		parts[i] = Words[b[i]]
	}
	return strings.Join(parts, "-"), nil
}

// NormalizeWords converts user-typed words (any case, spaces/hyphens) to canonical hyphenated lowercase.
func NormalizeWords(typed string) string {
	fields := strings.FieldsFunc(strings.ToLower(typed), func(r rune) bool {
		return r == '-' || r == ' ' || r == '\t' || r == '\n' || r == '\r'
	})
	return strings.Join(fields, "-")
}
