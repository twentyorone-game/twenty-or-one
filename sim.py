#!/usr/bin/env python3
"""
Equation Hi-Lo Monte Carlo simulator.

House rule: every equation must use ALL 4 number cards. With 4 numbers and no
concatenation you need exactly 3 binary operators, and every player holds
exactly 3 (+ - ÷, or × replacing + or −), so every equation uses all three
binary operators once. √ (from a J) is optional and goes on one number.

Betting is ignored: results are reported as the share of the pot each choice
wins (1.0 = whole pot, 0.5 = one half).

Usage:
  python sim.py                          # same as `sim` with defaults
  python sim.py sim                      # summary for 3-6 players + detail for 4
  python sim.py sim --players 5 --trials 100000 --detail 5
  python sim.py solve 7 3 5 2            # best HI / LO equations for a hand
  python sim.py solve 7 3 5 K --special Q --keep plus
"""
import argparse
import itertools
import math
import random
from collections import Counter, defaultdict
from functools import lru_cache

HI_TARGET, LO_TARGET = 20, 1
EPS = 1e-9
J, Q, K = 11, 12, 13
SUIT_SYMBOLS = ["♣", "♦", "♥", "♠"]  # index = tie-break rank (♠ Gold is best)
HI, LO, SWING = "HI", "LO", "SWING"

# Operator sets by hand configuration
CONFIGS = {
    "plain":      (("+", "-", "/"), False),  # no special card
    "sqrt":       (("+", "-", "/"), True),   # J: also has √
    "times_plus": (("+", "*", "/"), False),  # Q, discarded −, kept +
    "times_minus": (("-", "*", "/"), False), # Q, discarded +, kept −
}
OP_SYMBOL = {"+": "+", "-": "−", "*": "×", "/": "÷"}
RANK_NAME = {1: "A", 11: "J", 12: "Q", 13: "K"}


def card_value(rank):
    return 0 if rank == K else rank


def card_str(card):
    rank, suit = card
    return f"{RANK_NAME.get(rank, str(rank))}{SUIT_SYMBOLS[suit]}"


# ---------------------------------------------------------------- evaluation

def evaluate(nums, ops):
    """Evaluate n0 op0 n1 op1 n2 op2 n3 with standard precedence, no parens."""
    terms = [nums[0]]
    signs = []
    for op, x in zip(ops, nums[1:]):
        if op == "*":
            terms[-1] *= x
        elif op == "/":
            if x == 0:
                return None
            terms[-1] /= x
        else:
            signs.append(op)
            terms.append(x)
    total = terms[0]
    for s, t in zip(signs, terms[1:]):
        total = total + t if s == "+" else total - t
    return total


def expr_str(nums, ops, sqrt_idx):
    parts = []
    for i, n in enumerate(nums):
        parts.append(f"√{n}" if i == sqrt_idx else str(n))
        if i < len(ops):
            parts.append(OP_SYMBOL[ops[i]])
    return " ".join(parts)


@lru_cache(maxsize=None)
def best_equations(values, config):
    """values: sorted tuple of 4 card values. Returns dict with best HI and LO."""
    ops_set, has_sqrt = CONFIGS[config]
    best = {HI: (math.inf, None, None), LO: (math.inf, None, None)}
    sqrt_opts = [None] + (list(range(4)) if has_sqrt else [])
    for perm in set(itertools.permutations(values)):
        for ops in itertools.permutations(ops_set):
            for si in sqrt_opts:
                nums = [math.sqrt(v) if i == si else v for i, v in enumerate(perm)]
                r = evaluate(nums, ops)
                if r is None:
                    continue
                for side, target in ((HI, HI_TARGET), (LO, LO_TARGET)):
                    d = abs(r - target)
                    if d < best[side][0] - EPS:
                        best[side] = (d, r, expr_str(perm, ops, si))
    return best


# ---------------------------------------------------------------- dealing

class Player:
    def __init__(self):
        self.hidden = None
        self.up = []
        self.special = None  # 'J' or 'Q'

    @property
    def numbers(self):
        return [self.hidden] + self.up

    def config(self, q_keep):
        if self.special == "J":
            return "sqrt"
        if self.special == "Q":
            return "times_plus" if q_keep == "plus" else "times_minus"
        return "plain"


def new_deck(rng):
    deck = [(r, s) for r in range(1, 14) for s in range(4)]
    rng.shuffle(deck)
    return deck


def deal_hidden(deck, rng):
    while True:
        c = deck.pop()
        if c[0] in (J, Q):
            deck.insert(rng.randrange(len(deck) + 1), c)  # return it to the deck
            continue
        return c


def deal_faceup(p, deck, allow_special=True):
    while True:
        c = deck.pop()
        if c[0] in (J, Q):
            if allow_special and p.special is None:
                p.special = "J" if c[0] == J else "Q"
            continue  # keep as symbol (or discard), then draw a replacement
        p.up.append(c)
        return


def deal_table(n, rng):
    deck = new_deck(rng)
    players = [Player() for _ in range(n)]
    for p in players:
        p.hidden = deal_hidden(deck, rng)
    for _ in range(2):
        for p in players:
            deal_faceup(p, deck)
    for p in players:
        deal_faceup(p, deck, allow_special=False)  # final card: J/Q redrawn
    return players


# ---------------------------------------------------------------- payout

def tiebreak_keys(numbers):
    hi_card = max(numbers, key=lambda c: (card_value(c[0]), c[1]))
    lo_card = min(numbers, key=lambda c: (card_value(c[0]), -c[1]))
    return (card_value(hi_card[0]), hi_card[1]), (-card_value(lo_card[0]), lo_card[1])


def resolve(entries):
    """entries: list of dicts with side, hi_d, lo_d, hi_tb, lo_tb.
    Returns list of pot shares."""
    n = len(entries)
    active = set(range(n))

    def winner(side_names, dist_key, tb_key):
        pool = [i for i in active if entries[i]["side"] in side_names]
        if not pool:
            return None
        return max(pool, key=lambda i: (-round(entries[i][dist_key], 9), entries[i][tb_key]))

    while True:
        hw = winner((HI, SWING), "hi_d", "hi_tb")
        lw = winner((LO, SWING), "lo_d", "lo_tb")
        failed = {i for i in (hw, lw)
                  if i is not None and entries[i]["side"] == SWING and not (hw == i == lw)}
        if not failed:
            break
        active -= failed

    shares = [0.0] * n
    if hw is not None and hw == lw:
        shares[hw] = 1.0
    elif hw is None and lw is not None:
        shares[lw] = 1.0
    elif lw is None and hw is not None:
        shares[hw] = 1.0
    elif hw is not None:
        shares[hw] += 0.5
        shares[lw] += 0.5
    return shares


def choose_side(hi_d, lo_d, swing_threshold, tie_side):
    if swing_threshold is not None and hi_d <= swing_threshold + EPS and lo_d <= swing_threshold + EPS:
        return SWING
    if hi_d < lo_d - EPS:
        return HI
    if lo_d < hi_d - EPS:
        return LO
    return tie_side


# ---------------------------------------------------------------- simulation

def bucket(d):
    for lim, name in ((EPS, "exact"), (0.5, "≤0.5"), (1, "≤1"), (2, "≤2"), (5, "≤5")):
        if d <= lim + EPS:
            return name
    return ">5"


BUCKETS = ["exact", "≤0.5", "≤1", "≤2", "≤5", ">5"]


def simulate(n, trials, rng, q_keep, swing_threshold, tie_side):
    s = defaultdict(float)
    side_counts = Counter()
    win_by_bucket = {HI: defaultdict(lambda: [0, 0, 0.0]), LO: defaultdict(lambda: [0, 0, 0.0])}
    hand_stats = defaultdict(lambda: [0, 0, 0, 0.0, 0.0])  # count, exact20, exact1, sum hi_d, sum lo_d
    hero = defaultdict(float)

    for _ in range(trials):
        players = deal_table(n, rng)
        entries = []
        for p in players:
            vals = tuple(sorted(card_value(c[0]) for c in p.numbers))
            cfg = p.config(q_keep)
            b = best_equations(vals, cfg)
            hi_tb, lo_tb = tiebreak_keys(p.numbers)
            e = dict(hi_d=b[HI][0], lo_d=b[LO][0], hi_tb=hi_tb, lo_tb=lo_tb)
            e["side"] = choose_side(e["hi_d"], e["lo_d"], swing_threshold, tie_side)
            entries.append(e)
            # hand-level stats (for Q hands record both discard choices)
            cfgs = ["times_plus", "times_minus"] if p.special == "Q" else [cfg]
            for c in cfgs:
                bb = best_equations(vals, c)
                h = hand_stats[c]
                h[0] += 1
                h[1] += bb[HI][0] < EPS
                h[2] += bb[LO][0] < EPS
                h[3] += bb[HI][0]
                h[4] += bb[LO][0]

        shares = resolve(entries)
        sides = [e["side"] for e in entries]
        side_counts.update(sides)
        s["hi_empty"] += HI not in sides and SWING not in sides
        s["lo_empty"] += LO not in sides and SWING not in sides
        for e, sh in zip(entries, shares):
            if e["side"] in (HI, LO):
                d = e["hi_d"] if e["side"] == HI else e["lo_d"]
                rec = win_by_bucket[e["side"]][bucket(d)]
                rec[0] += 1
                rec[1] += sh > 0
                rec[2] += sh

        # counterfactual for player 0: what if they'd picked each side?
        alt = {}
        for side in (HI, LO, SWING):
            saved = entries[0]["side"]
            entries[0]["side"] = side
            alt[side] = resolve(entries)[0]
            entries[0]["side"] = saved
        hero["policy"] += shares[0]
        for side, v in alt.items():
            hero[side] += v
        hero["oracle"] += max(alt.values())
        hero["policy_was_best"] += shares[0] >= max(alt.values()) - EPS

    return dict(n=n, trials=trials, s=s, side_counts=side_counts,
                win_by_bucket=win_by_bucket, hand_stats=hand_stats, hero=hero)


# ---------------------------------------------------------------- reporting

def print_summary(results):
    print("\n=== Table summary (side choice: whichever target you're closer to) ===")
    print(f"{'players':>7} {'avg HI':>7} {'avg LO':>7} {'avg SW':>7} {'HI empty':>9} {'LO empty':>9}"
          f" {'fair share':>11} {'policy':>7} {'always HI':>10} {'always LO':>10} {'hindsight':>10}")
    for r in results:
        n, t, sc, h = r["n"], r["trials"], r["side_counts"], r["hero"]
        print(f"{n:>7} {sc[HI]/t:>7.2f} {sc[LO]/t:>7.2f} {sc[SWING]/t:>7.2f}"
              f" {r['s']['hi_empty']/t:>9.1%} {r['s']['lo_empty']/t:>9.1%}"
              f" {1/n:>11.3f} {h['policy']/t:>7.3f} {h[HI]/t:>10.3f} {h[LO]/t:>10.3f} {h['oracle']/t:>10.3f}")
    print("  (last five columns = one player's average share of the pot; 'hindsight' = always\n"
          "   picking the best side after seeing everyone's choices, an upper bound)")


def print_detail(r):
    t = r["trials"]
    print(f"\n=== Detail for {r['n']} players ({t:,} rounds) ===")
    print("\nBest achievable equation by hand type (all 4 numbers used):")
    names = {"plain": "+ − ÷ (no J/Q)", "sqrt": "+ − ÷ √ (J)",
             "times_plus": "+ × ÷ (Q, drop −)", "times_minus": "− × ÷ (Q, drop +)"}
    print(f"  {'hand type':<20} {'share':>7} {'P(=20)':>8} {'P(=1)':>7} {'avg |r−20|':>11} {'avg |r−1|':>10}")
    total = sum(v[0] for k, v in r["hand_stats"].items() if k != "times_minus")
    for k in ["plain", "sqrt", "times_plus", "times_minus"]:
        c, e20, e1, shd, sld = r["hand_stats"][k]
        if c:
            print(f"  {names[k]:<20} {c/total:>7.1%} {e20/c:>8.1%} {e1/c:>7.1%} {shd/c:>11.2f} {sld/c:>10.2f}")
    print("  (the two Q rows are the same Q hands evaluated with each discard choice)")

    print("\nHow often you win something, by side and how close you got:")
    print(f"  {'distance':<8} {'HI n':>8} {'HI win':>7} {'HI avg pot':>11} {'LO n':>8} {'LO win':>7} {'LO avg pot':>11}")
    for b in BUCKETS:
        row = f"  {b:<8}"
        for side in (HI, LO):
            n_, w_, sh_ = r["win_by_bucket"][side].get(b, [0, 0, 0.0])
            row += f" {n_:>8} {w_/n_:>7.1%} {sh_/n_:>11.3f}" if n_ else f" {n_:>8} {'-':>7} {'-':>11}"
        print(row)
    print("  (avg pot = average share of the pot: 0.5 for a half, 1.0 when your side's alone)")

    h = r["hero"]
    print("\nOne player's average pot share by choice (others use the 'closer' rule):")
    for k in ("policy", HI, LO, SWING, "oracle"):
        label = {"policy": "closer-target rule", "oracle": "hindsight best"}.get(k, f"always {k}")
        print(f"  {label:<20} {h[k]/t:.3f}")
    print(f"  closer-target rule was already the best choice {h['policy_was_best']/t:.1%} of the time")


def run_sim(args):
    rng = random.Random(args.seed)
    results = []
    for n in args.players:
        results.append(simulate(n, args.trials, rng, args.q_keep, args.swing_threshold, args.tie_side))
    print_summary(results)
    for r in results:
        if r["n"] == args.detail:
            print_detail(r)


def parse_card(tok):
    tok = tok.upper()
    return {"A": 1, "K": 0}.get(tok) if tok in ("A", "K") else int(tok)


def run_solve(args):
    vals = tuple(sorted(parse_card(t) for t in args.cards))
    if len(vals) != 4 or any(v < 0 or v > 10 for v in vals):
        raise SystemExit("Give exactly 4 number cards (A, 2-10, K).")
    cfg = {"none": "plain", "J": "sqrt"}.get(args.special) or \
        ("times_plus" if args.keep == "plus" else "times_minus")
    b = best_equations(vals, cfg)
    ops_set, has_sqrt = CONFIGS[cfg]
    print(f"Cards {vals}, operators {' '.join(OP_SYMBOL[o] for o in ops_set)}{' √' if has_sqrt else ''}")
    for side, target in ((HI, HI_TARGET), (LO, LO_TARGET)):
        d, val, ex = b[side]
        if ex is None:
            print(f"  {side}: no valid equation")
        else:
            print(f"  {side}: {ex} = {val:.4g}   (distance {d:.4g} from {target})")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    a = sub.add_parser("sim", help="Monte Carlo simulation")
    a.add_argument("--players", type=int, nargs="+", default=[3, 4, 5, 6])
    a.add_argument("--trials", type=int, default=30000)
    a.add_argument("--seed", type=int, default=None)
    a.add_argument("--detail", type=int, default=4, help="player count to print the detailed breakdown for")
    a.add_argument("--q-keep", choices=["plus", "minus"], default="plus",
                   help="when you draw a Q, which of + / − you keep (default plus)")
    a.add_argument("--swing-threshold", type=float, default=None,
                   help="declare SWING when both distances are within this (default: never swing)")
    a.add_argument("--tie-side", choices=[HI, LO], default=HI,
                   help="side to pick when equally close to both targets")
    a.set_defaults(func=run_sim)

    b = sub.add_parser("solve", help="best equations for one hand")
    b.add_argument("cards", nargs=4, help="four number cards, e.g. 7 3 5 K (A=1, K=0)")
    b.add_argument("--special", choices=["none", "J", "Q"], default="none")
    b.add_argument("--keep", choices=["plus", "minus"], default="plus",
                   help="with a Q, which of + / − you kept")
    b.set_defaults(func=run_solve)

    import sys
    argv = sys.argv[1:] or ["sim"]  # no arguments (e.g. VS Code Run button) -> run the simulation
    args = ap.parse_args(argv)
    args.func(args)


if __name__ == "__main__":
    main()
