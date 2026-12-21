"""Run from repo root with Python, PyYAML and Node.js."""
import json
import subprocess
from pathlib import Path

import yaml

recipes = {}
for path in Path("_recipes").glob("*.md"):
    recipe = yaml.safe_load(path.read_text().split("---", 2)[1])
    rows = recipes[path.stem] = recipe["ingredients"]
    groups = []
    for row in rows:
        assert row["text"] and row["group"], (path, row)
        assert 1 <= row["step"] <= len(recipe["instructions"]), (path, row)
        if not groups or groups[-1] != row["group"]:
            assert row["group"] not in groups, (path, row)
            groups.append(row["group"])

rolls = recipes["clone-of-a-cinnabon"]
assert [(row["group"], row["step"]) for row in rolls] == (
    [("Dough", 1)] * 7 + [("Filling", 4)] * 3 + [("Icing", 8)] * 5
)
source = Path("assets/js/recipe-mode.js").read_text()
scaling = source[source.index("const UNICODE_FRACS"):source.index("function scaleServings")]
tests = r"""
const assert = require("node:assert/strict");
const sizes = [0.5, 1, 2, 3, 4];
for (const row of Object.values(recipes).flat()) {
  for (const size of sizes) {
    const result = scaleIngredient(row.text, size);
    assert(result && !/NaN|Infinity|^0 /.test(result), result);
  }
}
const rolls = recipes["clone-of-a-cinnabon"];
const atSizes = text => sizes.map(size => scaleIngredient(text, size));
const icing = ["1/16", "⅛", "¼", "⅜", "½"].map(q => q + " teaspoon salt");
assert.deepEqual(atSizes("0.125 teaspoon salt"), icing);
assert.deepEqual(atSizes(rolls[14].text), icing);
assert.deepEqual(atSizes(rolls[4].text), ["½ teaspoon salt", "1 teaspoon salt",
  "2 teaspoons salt", "1 tablespoon salt", "1 ⅓ tablespoons salt"]);
assert.equal(scaleIngredient("2 1/8 cups flour", 0.5), "1 1/16 cups flour");
assert.equal(scaleIngredient("1/3 cup butter", 3), "1 cup butter");
assert.equal(scaleIngredient("1/3 cup butter", 0.5), "1/6 cup butter");
assert.equal(scaleIngredient("1-2 tsp salt", 3), "1–2 tbsp salt");
console.log(Object.values(recipes).flat().length, "ingredients checked at five sizes");
"""
subprocess.run(["node"], input=f"const recipes = {json.dumps(recipes)};\n" + scaling + tests,
               text=True, check=True)
