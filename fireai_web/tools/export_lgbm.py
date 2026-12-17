"""Export Yadav's trained LightGBM bundle (models/lgbm_training_fires.joblib) to a flat JSON that the
browser evaluates (engine.js). Run from the repository root with the main environment:  python fireai_web/tools/export_lgbm.py"""
import json
from collections import Counter
from pathlib import Path

import joblib

HERE = Path(__file__).resolve().parent.parent
SRC = HERE.parent / "models" / "lgbm_training_fires.joblib"
b = joblib.load(SRC)
assert list(b["groups"]) == ["all"], b["groups"]
m = b["models"]["all"]
d = m.booster_.dump_model()
assert d["objective"].startswith("binary"), d["objective"]
kinds = Counter()
trees = []
for t in d["tree_info"]:
    feat, thr, left, right, leaves = [], [], [], [], []
    def walk(n):
        if "leaf_index" in n or "leaf_value" in n and "split_feature" not in n:
            leaves.append(n["leaf_value"]); return ~(len(leaves) - 1)
        kinds[(n["decision_type"], n["missing_type"], n["default_left"])] += 1
        i = len(feat); feat.append(n["split_feature"]); thr.append(n["threshold"]); left.append(0); right.append(0)
        left[i] = walk(n["left_child"]); right[i] = walk(n["right_child"])
        return i
    root = walk(t["tree_structure"])
    trees.append(dict(root=root, f=feat, t=thr, l=left, r=right, v=leaves))
out = dict(source=SRC.name, features=[b["features"][i] for i in b["groups"]["all"]], centred=bool(b["centred"]), centred_features=["dNBR", "RdNBR", "RBR", "dNDVI", "dNBR2", "dBAIS2", "dMIRBI", "dB08", "dB12"],
           objective=d["objective"], n_trees=len(trees), trees=trees, split_kinds={str(k): v for k, v in kinds.items()})
(HERE / "model" / "lgbm_training_fires.json").write_text(json.dumps(out, separators=(",", ":")))
print(out["features"], out["centred"], b["type"], b["hyperparameters"], out["n_trees"], dict(kinds))
print("size KB", round((HERE / "model" / "lgbm_training_fires.json").stat().st_size / 1024))
