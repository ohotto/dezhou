"""
摸鱼德州 (Texas Hold'em Poker) 核心游戏引擎
服务端权威状态机：
- 完整无限注德州扑克规则（盲注 / 前注 / 庄位轮转 / 双人单挑特殊位序）
- 最小加注与短码全压不重开加注权（acted_since_full_raise）
- 主池 / 多层边池精确拆分、未跟注超额退回、奇筹码按庄左顺时针分配
- 全压跑牌（Runout）逐街发公共牌与电视扑克亮牌
- 7选5 最佳牌型评估与最佳5张高亮 ID、翻牌前/翻牌后蒙特卡洛胜率+听牌 AI
- 房主管理、托管、筹码发放、玩家借贷 IOU / 还款结清、全局战绩账单与趣味称号
"""

from __future__ import annotations

import itertools
import random
import time
import uuid
from collections import Counter
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

SUITS = ["spades", "hearts", "clubs", "diamonds"]
SUIT_SYMBOLS = {"spades": "♠", "hearts": "♥", "clubs": "♣", "diamonds": "♦"}
SUIT_INDEX = {"spades": 0, "hearts": 1, "clubs": 2, "diamonds": 3}
RANKS = list(range(2, 15))
RANK_LABELS = {
    2: "2", 3: "3", 4: "4", 5: "5", 6: "6", 7: "7", 8: "8",
    9: "9", 10: "10", 11: "J", 12: "Q", 13: "K", 14: "A",
}

HAND_TYPE_NAMES = {
    10: "皇家同花顺",
    9: "同花顺",
    8: "四条",
    7: "葫芦",
    6: "同花",
    5: "顺子",
    4: "三条",
    3: "两对",
    2: "一对",
    1: "高牌",
}

STREET_NAMES = {
    "preflop": "翻牌前",
    "flop": "翻牌",
    "turn": "转牌",
    "river": "河牌",
    "showdown": "摊牌",
}

ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
VALID_AI_SPEEDS = ("slow", "normal", "fast")
VALID_TURN_TIMEOUTS = (0, 15, 20, 30, 45, 60)
VALID_AUTO_NEXT_SECONDS = (0, 15, 30, 45, 60)

BOT_NAMES = [
    "高进",
    "发哥",
    "阿星",
    "德州老王",
    "十三姨",
    "小刀",
    "河牌侠",
    "摸鱼雀圣",
]
BOT_STYLES = ("tight", "balanced", "loose", "tricky")


@dataclass(frozen=True)
class Card:
    suit: str
    rank: int  # 2..14

    @property
    def id(self) -> str:
        return f"{self.suit}_{self.rank}"

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "suit": self.suit,
            "symbol": SUIT_SYMBOLS[self.suit],
            "rank": self.rank,
            "label": RANK_LABELS[self.rank],
        }


def create_deck() -> List[Card]:
    deck = [Card(suit=s, rank=r) for s in SUITS for r in RANKS]
    random.shuffle(deck)
    return deck


def _straight_high(unique_ranks_desc: List[int]) -> int:
    """从降序去重点数列表中找出最大顺子顶牌，无顺子返回 0。支持 A-2-3-4-5 -> 5。"""
    if len(unique_ranks_desc) < 5:
        return 0
    ranks = list(unique_ranks_desc)
    if ranks[0] == 14:
        ranks.append(1)
    run = 1
    for i in range(1, len(ranks)):
        if ranks[i - 1] - ranks[i] == 1:
            run += 1
            if run >= 5:
                return ranks[i - 4]
        elif ranks[i - 1] != ranks[i]:
            run = 1
    return 0


def _score_7_fast(cards: List[Card]) -> Tuple[int, Tuple[int, ...]]:
    """高速 5~7 张德州牌力评分，仅返回 (level, tiebreak)，供 AI 蒙特卡洛使用。"""
    suit_buckets: List[List[int]] = [[], [], [], []]
    rank_counts: Dict[int, int] = {}
    for c in cards:
        suit_buckets[SUIT_INDEX[c.suit]].append(c.rank)
        rank_counts[c.rank] = rank_counts.get(c.rank, 0) + 1

    flush_ranks: Optional[List[int]] = None
    for b in suit_buckets:
        if len(b) >= 5:
            b.sort(reverse=True)
            flush_ranks = b
            break

    if flush_ranks is not None:
        sf_high = _straight_high(flush_ranks)
        if sf_high > 0:
            if sf_high == 14:
                return (10, (14,))
            return (9, (sf_high,))

    groups = sorted(((cnt, r) for r, cnt in rank_counts.items()), reverse=True)
    c0, r0 = groups[0]
    if c0 == 4:
        kicker = max(r for r in rank_counts if r != r0)
        return (8, (r0, kicker))

    if c0 == 3:
        pair_candidates = [r for cnt, r in groups[1:] if cnt >= 2]
        if pair_candidates:
            return (7, (r0, max(pair_candidates)))

    if flush_ranks is not None:
        return (6, tuple(flush_ranks[:5]))

    unique_desc = sorted(rank_counts.keys(), reverse=True)
    st_high = _straight_high(unique_desc)
    if st_high > 0:
        return (5, (st_high,))

    if c0 == 3:
        kickers = [r for r in unique_desc if r != r0][:2]
        return (4, (r0, *kickers))

    if c0 == 2:
        pairs = sorted((r for cnt, r in groups if cnt == 2), reverse=True)
        if len(pairs) >= 2:
            p1, p2 = pairs[0], pairs[1]
            kicker = max(r for r in unique_desc if r != p1 and r != p2)
            return (3, (p1, p2, kicker))
        kickers = [r for r in unique_desc if r != r0][:3]
        return (2, (r0, *kickers))

    return (1, tuple(unique_desc[:5]))


def _evaluate_exact_5(five: List[Card]) -> Tuple[int, Tuple[int, ...]]:
    ranks = sorted((c.rank for c in five), reverse=True)
    suits = {c.suit for c in five}
    is_flush = len(suits) == 1
    unique_desc = sorted(set(ranks), reverse=True)
    st_high = _straight_high(unique_desc) if len(unique_desc) == 5 else 0

    if is_flush and st_high > 0:
        return (10 if st_high == 14 else 9, (st_high,))

    counts = Counter(ranks)
    groups = sorted(((cnt, r) for r, cnt in counts.items()), reverse=True)
    if groups[0][0] == 4:
        return (8, (groups[0][1], groups[1][1]))
    if groups[0][0] == 3 and groups[1][0] == 2:
        return (7, (groups[0][1], groups[1][1]))
    if is_flush:
        return (6, tuple(ranks))
    if st_high > 0:
        return (5, (st_high,))
    if groups[0][0] == 3:
        kickers = sorted((r for cnt, r in groups[1:]), reverse=True)
        return (4, (groups[0][1], *kickers))
    if groups[0][0] == 2 and groups[1][0] == 2:
        p1, p2 = sorted((groups[0][1], groups[1][1]), reverse=True)
        return (3, (p1, p2, groups[2][1]))
    if groups[0][0] == 2:
        kickers = sorted((r for cnt, r in groups[1:]), reverse=True)
        return (2, (groups[0][1], *kickers))
    return (1, tuple(ranks))


def format_hand_label(level: int, tiebreak: Tuple[int, ...]) -> str:
    """生成直观的中文牌型描述，如 '一对 A'、'两对 K·9'、'葫芦 Q·7'。"""
    base = HAND_TYPE_NAMES.get(level, "高牌")
    if level == 10:
        return "皇家同花顺"
    if level == 9:
        return f"同花顺 {RANK_LABELS[tiebreak[0]]}高"
    if level == 8:
        return f"四条 {RANK_LABELS[tiebreak[0]]}"
    if level == 7:
        return f"葫芦 {RANK_LABELS[tiebreak[0]]}带{RANK_LABELS[tiebreak[1]]}"
    if level == 6:
        return f"同花 {RANK_LABELS[tiebreak[0]]}高"
    if level == 5:
        return f"顺子 {RANK_LABELS[tiebreak[0]]}高"
    if level == 4:
        return f"三条 {RANK_LABELS[tiebreak[0]]}"
    if level == 3:
        return f"两对 {RANK_LABELS[tiebreak[0]]}·{RANK_LABELS[tiebreak[1]]}"
    if level == 2:
        return f"一对 {RANK_LABELS[tiebreak[0]]}"
    if tiebreak:
        return f"高牌 {RANK_LABELS[tiebreak[0]]}"
    return base


def evaluate_best_hand(cards: List[Card]) -> Tuple[int, Tuple[int, ...], str, List[Card]]:
    """
    评估 2~7 张牌的最佳德州牌型。
    返回 (level, tiebreak, 中文牌型名, best_cards)。
    """
    n = len(cards)
    if n < 2:
        return (0, (), "", [])
    if n < 5:
        counts = Counter(c.rank for c in cards)
        groups = sorted(((cnt, r) for r, cnt in counts.items()), reverse=True)
        unique_desc = sorted(counts.keys(), reverse=True)
        if groups[0][0] == 2:
            r0 = groups[0][1]
            best = [c for c in cards if c.rank == r0]
            kickers = [r for r in unique_desc if r != r0]
            tb = (r0, *kickers)
            return (2, tb, format_hand_label(2, tb), best)
        tb = tuple(unique_desc)
        return (1, tb, format_hand_label(1, tb), sorted(cards, key=lambda c: c.rank, reverse=True)[:1])

    best_key: Optional[Tuple[int, Tuple[int, ...]]] = None
    best_five: List[Card] = []
    for combo in itertools.combinations(cards, 5):
        key = _evaluate_exact_5(list(combo))
        if best_key is None or key > best_key:
            best_key = key
            best_five = list(combo)
    assert best_key is not None
    level, tiebreak = best_key
    # 将关键牌排在前面便于阅读
    best_five.sort(key=lambda c: (c.rank, SUIT_INDEX[c.suit]), reverse=True)
    return (level, tiebreak, format_hand_label(level, tiebreak), best_five)


def preflop_hand_label(cards: List[Card]) -> str:
    if len(cards) != 2:
        return ""
    r1, r2 = sorted((cards[0].rank, cards[1].rank), reverse=True)
    if r1 == r2:
        return f"口袋对 {RANK_LABELS[r1]}"
    suited = cards[0].suit == cards[1].suit
    gap = r1 - r2
    if suited and gap == 1:
        return f"同花连张 {RANK_LABELS[r1]}{RANK_LABELS[r2]}"
    if suited:
        return f"同花 {RANK_LABELS[r1]}{RANK_LABELS[r2]}"
    if gap == 1:
        return f"连张 {RANK_LABELS[r1]}{RANK_LABELS[r2]}"
    return f"高牌 {RANK_LABELS[r1]}{RANK_LABELS[r2]}"


def detect_draws(hole: List[Card], board: List[Card]) -> dict:
    """检测翻牌/转牌阶段的常见听牌（同花听牌、两头顺听牌、卡顺听牌）。"""
    all_cards = hole + board
    result = {"flush_draw": False, "oesd": False, "gutshot": False, "outs": 0}
    if len(board) < 3 or len(board) >= 5:
        return result

    suit_counts = Counter(c.suit for c in all_cards)
    for s, cnt in suit_counts.items():
        if cnt == 4:
            result["flush_draw"] = True
            break

    unique_ranks = set(c.rank for c in all_cards)
    if 14 in unique_ranks:
        unique_ranks.add(1)

    # 统计能组成顺子的空缺点数数量
    straight_out_ranks = set()
    for low in range(1, 11):
        window = set(range(low, low + 5))
        missing = window - unique_ranks
        if len(missing) == 1:
            straight_out_ranks.update(missing)
    if len(straight_out_ranks) >= 2:
        result["oesd"] = True
    elif len(straight_out_ranks) == 1:
        result["gutshot"] = True

    outs = 0
    if result["flush_draw"]:
        outs += 9
    if result["oesd"]:
        outs += 8 if not result["flush_draw"] else 6
    elif result["gutshot"]:
        outs += 4 if not result["flush_draw"] else 3
    result["outs"] = outs
    return result


def preflop_chen_score(cards: List[Card]) -> float:
    """返回翻牌前手牌评分（约 0..100）。"""
    if len(cards) != 2:
        return 20.0
    r1, r2 = sorted((cards[0].rank, cards[1].rank), reverse=True)
    suited = cards[0].suit == cards[1].suit

    high_pts = {
        14: 10.0, 13: 8.0, 12: 7.0, 11: 6.0, 10: 5.0,
        9: 4.5, 8: 4.0, 7: 3.5, 6: 3.0, 5: 2.5, 4: 2.0, 3: 1.5, 2: 1.0,
    }[r1]

    if r1 == r2:
        score = max(5.0, high_pts * 2.0)
        if r1 == 5:
            score = 6.0
    else:
        score = high_pts
        if suited:
            score += 2.0
        gap = r1 - r2 - 1
        if gap == 1:
            score -= 1.0
        elif gap == 2:
            score -= 2.0
        elif gap == 3:
            score -= 4.0
        elif gap >= 4:
            score -= 5.0
        if gap <= 1 and r1 < 12:
            score += 1.0

    # 归一化到 0..100（AA=20 -> 100, 72o=-1 -> ~10）
    return max(5.0, min(100.0, (score + 2.0) / 22.0 * 100.0))


def estimate_equity_mc(hole: List[Card], board: List[Card], num_opponents: int, iterations: int = 80) -> float:
    """轻量蒙特卡洛胜率估算（0.0..1.0），用于 AI 翻牌后决策。"""
    num_opponents = max(1, min(7, num_opponents))
    known = {c.id for c in hole} | {c.id for c in board}
    deck = [Card(s, r) for s in SUITS for r in RANKS if f"{s}_{r}" not in known]
    need_board = max(0, 5 - len(board))
    need_total = need_board + num_opponents * 2
    if need_total > len(deck):
        return 0.5

    wins = 0.0
    for _ in range(iterations):
        sample = random.sample(deck, need_total)
        sim_board = board + sample[:need_board]
        my_score = _score_7_fast(hole + sim_board)

        idx = need_board
        ties = 0
        lost = False
        for _op in range(num_opponents):
            op_hole = [sample[idx], sample[idx + 1]]
            idx += 2
            op_score = _score_7_fast(op_hole + sim_board)
            if op_score > my_score:
                lost = True
                break
            if op_score == my_score:
                ties += 1
        if not lost:
            wins += 1.0 / (ties + 1)
    return wins / iterations


@dataclass
class Player:
    player_id: str
    name: str
    seat: int
    chips: int = 2000
    is_bot: bool = False
    bot_style: str = "balanced"
    connected: bool = True
    ready: bool = False
    auto_play: bool = False
    # 单局状态
    in_hand: bool = False
    folded: bool = False
    all_in: bool = False
    cards: List[Card] = field(default_factory=list)
    ante_paid: int = 0
    street_bet: int = 0     # 本街累计投入
    bet_total: int = 0      # 本局累计投入（含前注与各街）
    position_tag: str = ""  # SB / BB / UTG / BTN 等
    last_action: str = ""
    round_action: str = ""  # 本街最近一次行动气泡
    action_history: List[dict] = field(default_factory=list)
    revealed_cards: bool = False  # 赢家通过「亮牌」主动展示
    # 全局账单与战绩统计
    total_in: int = 2000
    borrowed_total: int = 0
    lent_total: int = 0
    hands_played: int = 0
    hands_won: int = 0
    stat_biggest_win: int = 0
    stat_royal_flushes: int = 0
    stat_straight_flushes: int = 0
    stat_quads: int = 0
    stat_full_houses: int = 0
    stat_flushes: int = 0
    stat_all_ins: int = 0
    stat_fold_wins: int = 0
    # 本局行为与 AI 画像/情绪
    raises_this_hand: int = 0
    vpip_hands: int = 0
    pfr_hands: int = 0
    bot_tilt: float = 0.0
    bot_confidence: float = 0.0
    bot_lose_streak: int = 0
    bot_chatted_this_hand: bool = False
    entered_voluntarily: bool = False
    raised_preflop: bool = False

    @property
    def is_active_in_hand(self) -> bool:
        return self.in_hand and not self.folded

    @property
    def net_profit(self) -> int:
        return self.chips + self.lent_total - self.borrowed_total - self.total_in

    def reset_for_new_hand(self) -> None:
        self.in_hand = False
        self.folded = False
        self.all_in = False
        self.cards = []
        self.ante_paid = 0
        self.street_bet = 0
        self.bet_total = 0
        self.position_tag = ""
        self.last_action = ""
        self.round_action = ""
        self.action_history = []
        self.revealed_cards = False
        self.raises_this_hand = 0
        self.bot_chatted_this_hand = False
        self.entered_voluntarily = False
        self.raised_preflop = False

    def record_action(self, street: str, label: str, amount: int = 0, set_round_label: bool = True) -> None:
        self.last_action = label
        if set_round_label:
            self.round_action = label
        self.action_history.append({
            "street": street,
            "street_name": STREET_NAMES.get(street, street),
            "label": label,
            "amount": amount,
            "ts": int(time.time() * 1000),
        })


@dataclass
class RoomConfig:
    small_blind: int = 10
    big_blind: int = 20
    ante: int = 0
    starting_chips: int = 2000
    max_players: int = 6
    ai_speed: str = "normal"     # slow | normal | fast
    turn_timeout: int = 30       # 秒，0=不限时
    auto_next_seconds: int = 30  # 秒，0=手动开局

    def to_dict(self) -> dict:
        return {
            "small_blind": self.small_blind,
            "big_blind": self.big_blind,
            "ante": self.ante,
            "starting_chips": self.starting_chips,
            "max_players": self.max_players,
            "ai_speed": self.ai_speed,
            "turn_timeout": self.turn_timeout,
            "auto_next_seconds": self.auto_next_seconds,
        }


class GameRoom:
    def __init__(self, code: str, host_id: str, config: Optional[RoomConfig] = None):
        self.code = code
        self.host_id = host_id
        self.config = config or RoomConfig()
        self.players: Dict[str, Player] = {}
        self.status: str = "waiting"   # waiting | playing | showdown
        self.street: str = "preflop"   # preflop | flop | turn | river | showdown
        self.deck: List[Card] = []
        self.community_cards: List[Card] = []
        self.pot: int = 0
        self.current_bet: int = 0
        self.last_full_raise: int = self.config.big_blind
        self.dealer_seat: int = -1
        self.sb_seat: int = -1
        self.bb_seat: int = -1
        self.current_turn_id: Optional[str] = None
        self.acted_this_street: set[str] = set()
        self.acted_since_full_raise: set[str] = set()
        self.in_runout: bool = False
        self.runout_reveal: bool = False
        self.hand_number: int = 0
        self.turn_deadline: Optional[float] = None
        self.turn_seq: int = 0
        self.auto_next_hand_deadline: Optional[float] = None
        self.auto_next_paused: bool = False
        self.pause_request_event: Optional[dict] = None
        self.logs: List[dict] = []
        self.last_result: Optional[dict] = None
        self.last_action_event: Optional[dict] = None
        self.last_street_event: Optional[dict] = None
        self.last_chat_event: Optional[dict] = None
        self.bot_chat_count_this_hand: int = 0
        self.pending_loans: Dict[str, dict] = {}
        self.loan_history: List[dict] = []
        self.left_players_ledger: Dict[str, dict] = {}
        self.grant_count: int = 0
        self.grant_total_per_player: int = 0
        self.created_at: float = time.time()
        self.updated_at: float = time.time()

    def _log(self, text: str, kind: str = "info") -> None:
        self.logs.append({
            "id": uuid.uuid4().hex[:8],
            "text": text,
            "kind": kind,
            "ts": int(time.time() * 1000),
        })
        if len(self.logs) > 60:
            self.logs = self.logs[-60:]

    def _emit_action(self, player: Player, action_type: str, label: str, amount: int = 0) -> None:
        self.last_action_event = {
            "id": uuid.uuid4().hex[:8],
            "player_id": player.player_id,
            "player_name": player.name,
            "action_type": action_type,
            "label": label,
            "amount": amount,
            "street": self.street,
            "ts": int(time.time() * 1000),
        }

    def _emit_street(self, street: str, count_new: int = 0) -> None:
        self.last_street_event = {
            "id": uuid.uuid4().hex[:8],
            "street": street,
            "street_name": STREET_NAMES.get(street, street),
            "count_new": count_new,
            "board_len": len(self.community_cards),
            "in_runout": self.in_runout,
            "ts": int(time.time() * 1000),
        }

    def _reset_turn_deadline(self) -> None:
        self.turn_seq += 1
        if (
            self.status == "playing"
            and not self.in_runout
            and self.current_turn_id
            and self.config.turn_timeout > 0
        ):
            self.turn_deadline = time.time() + self.config.turn_timeout
        else:
            self.turn_deadline = None

    def _refresh_auto_next_hand_deadline(self, reset: bool = False) -> None:
        if (
            self.status != "showdown"
            or self.hand_number <= 0
            or self.config.auto_next_seconds <= 0
            or self.auto_next_paused
        ):
            self.auto_next_hand_deadline = None
            return
        eligible = [p for p in self.ordered_players() if p.chips >= 1]
        if len(eligible) < 2:
            self.auto_next_hand_deadline = None
            return
        if reset or self.auto_next_hand_deadline is None:
            self.auto_next_hand_deadline = time.time() + self.config.auto_next_seconds

    def pause_auto_next(self, host_id: str) -> Tuple[bool, Optional[str]]:
        if host_id != self.host_id:
            return False, "只有房主可以暂停倒计时"
        if self.status != "showdown" or self.hand_number <= 0:
            return False, "当前不在局间倒计时中"
        if self.auto_next_hand_deadline is None:
            return False, "当前没有运行中的倒计时"
        self.auto_next_paused = True
        self.auto_next_hand_deadline = None
        self.pause_request_event = None
        host = self.players.get(host_id)
        host_name = host.name if host else "房主"
        self._log(f"⏸ 房主 {host_name} 暂停了下一局自动倒计时", "info")
        self.updated_at = time.time()
        return True, None

    def request_pause_auto_next(self, player_id: str) -> Tuple[bool, Optional[str]]:
        if self.status != "showdown" or self.hand_number <= 0:
            return False, "当前不在局间倒计时中"
        if self.auto_next_hand_deadline is None:
            return False, "当前倒计时已暂停"
        p = self.players.get(player_id)
        if not p or p.is_bot:
            return False, "无效的玩家"
        if p.player_id == self.host_id:
            return self.pause_auto_next(player_id)
        self.pause_request_event = {
            "id": uuid.uuid4().hex[:8],
            "player_id": p.player_id,
            "player_name": p.name,
            "ts": int(time.time() * 1000),
        }
        self._log(f"✋ {p.name} 请求暂停下一局自动倒计时", "info")
        self.updated_at = time.time()
        return True, None

    def set_ai_speed(self, speed: str) -> Tuple[bool, Optional[str]]:
        if speed not in VALID_AI_SPEEDS:
            return False, "无效的 AI 速度选项"
        self.config.ai_speed = speed
        names = {"slow": "慢速", "normal": "正常", "fast": "快速"}
        self._log(f"房主将 AI 思考速度调整为「{names[speed]}」", "info")
        self.updated_at = time.time()
        return True, None

    def ordered_players(self) -> List[Player]:
        return sorted(self.players.values(), key=lambda p: p.seat)

    def _next_free_seat(self) -> Optional[int]:
        taken = {p.seat for p in self.players.values()}
        for seat in range(self.config.max_players):
            if seat not in taken:
                return seat
        return None

    def add_player(
        self,
        name: str,
        player_id: Optional[str] = None,
        is_bot: bool = False,
        bot_style: str = "balanced",
    ) -> Tuple[Optional[Player], Optional[str]]:
        if player_id and player_id in self.players:
            p = self.players[player_id]
            p.connected = True
            self.updated_at = time.time()
            return p, None

        if len(self.players) >= self.config.max_players:
            return None, "房间已满"

        seat = self._next_free_seat()
        if seat is None:
            return None, "房间没有空位"

        pid = player_id or uuid.uuid4().hex[:12]
        clean_name = (name or "").strip()[:12] or f"玩家{seat + 1}"
        archived = self.left_players_ledger.pop(pid, None)
        if archived:
            init_chips = archived["chips"]
            init_total_in = archived["total_in"]
            init_borrowed = archived["borrowed_total"]
            init_lent = archived["lent_total"]
            init_played = archived["hands_played"]
            init_won = archived["hands_won"]
        else:
            init_chips = self.config.starting_chips
            init_total_in = self.config.starting_chips
            init_borrowed = 0
            init_lent = 0
            init_played = 0
            init_won = 0

        player = Player(
            player_id=pid,
            name=clean_name,
            seat=seat,
            chips=init_chips,
            is_bot=is_bot,
            bot_style=bot_style,
            connected=True,
            ready=(init_chips >= 1) if is_bot else False,
            total_in=init_total_in,
            borrowed_total=init_borrowed,
            lent_total=init_lent,
            hands_played=init_played,
            hands_won=init_won,
        )
        if archived:
            player.stat_biggest_win = archived.get("stat_biggest_win", 0)
            player.stat_royal_flushes = archived.get("stat_royal_flushes", 0)
            player.stat_straight_flushes = archived.get("stat_straight_flushes", 0)
            player.stat_quads = archived.get("stat_quads", 0)
            player.stat_full_houses = archived.get("stat_full_houses", 0)
            player.stat_flushes = archived.get("stat_flushes", 0)
            player.stat_all_ins = archived.get("stat_all_ins", 0)
            player.stat_fold_wins = archived.get("stat_fold_wins", 0)

        self.players[pid] = player
        if not self.host_id or self.host_id not in self.players:
            self.host_id = pid
        self._log(f"{player.name} 加入了房间（{seat + 1}号座）", "join")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return player, None

    def add_bot(self) -> Tuple[Optional[Player], Optional[str]]:
        used = {p.name for p in self.players.values()}
        avail = [n for n in BOT_NAMES if n not in used]
        name = random.choice(avail) if avail else f"AI{len(self.players) + 1}"
        style = random.choice(BOT_STYLES)
        return self.add_player(name=name, is_bot=True, bot_style=style)

    def remove_bot(self, bot_id: str) -> Tuple[bool, Optional[str]]:
        if self.status == "playing":
            return False, "对局进行中不能移除机器人"
        p = self.players.get(bot_id)
        if not p or not p.is_bot:
            return False, "未找到该机器人"
        del self.players[bot_id]
        self._log(f"移除了 {p.name}", "leave")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return True, None

    def remove_player(self, player_id: str) -> None:
        p = self.players.get(player_id)
        if not p:
            return
        was_playing = self.status == "playing" and p.is_active_in_hand
        was_turn = self.status == "playing" and self.current_turn_id == player_id
        name = p.name
        seat = p.seat
        if was_playing:
            p.folded = True
            p.record_action(self.street, "离场弃牌")

        self.left_players_ledger[player_id] = {
            "player_id": p.player_id,
            "name": p.name,
            "is_bot": p.is_bot,
            "chips": p.chips,
            "total_in": p.total_in,
            "borrowed_total": p.borrowed_total,
            "lent_total": p.lent_total,
            "hands_played": p.hands_played,
            "hands_won": p.hands_won,
            "stat_biggest_win": p.stat_biggest_win,
            "stat_royal_flushes": p.stat_royal_flushes,
            "stat_straight_flushes": p.stat_straight_flushes,
            "stat_quads": p.stat_quads,
            "stat_full_houses": p.stat_full_houses,
            "stat_flushes": p.stat_flushes,
            "stat_all_ins": p.stat_all_ins,
            "stat_fold_wins": p.stat_fold_wins,
            "net": p.net_profit,
            "is_left": True,
        }
        for lid in list(self.pending_loans.keys()):
            ln = self.pending_loans[lid]
            if ln["borrower_id"] == player_id or ln["lender_id"] == player_id:
                del self.pending_loans[lid]
        # 注意：若该玩家在本局曾投入筹码，保留其贡献于历史边池（保存在 pot 中，不丢筹码）
        # 如果离场玩家已有 bet_total > 0，将其贡献记到 orphan_contributions 以便边池精确分配
        if self.status == "playing" and p.bet_total > 0:
            self._record_orphan_contribution(p)

        del self.players[player_id]
        self._log(f"{name} 离开了房间", "leave")

        if self.host_id == player_id:
            humans = [pl for pl in self.ordered_players() if not pl.is_bot]
            if humans:
                self.host_id = humans[0].player_id
                self._log(f"{humans[0].name} 成为新房主", "info")
            elif self.players:
                self.host_id = self.ordered_players()[0].player_id
            else:
                self.host_id = ""

        if self.status == "playing":
            active = self.active_players()
            if len(active) <= 1:
                self._finish_hand_by_last_standing()
            elif not self.in_runout and was_turn:
                self._after_player_action(seat)
        elif self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()

    def _record_orphan_contribution(self, p: Player) -> None:
        if not hasattr(self, "_orphan_bets"):
            self._orphan_bets: List[Tuple[str, int, int]] = []
        self._orphan_bets.append((p.player_id, p.ante_paid, p.bet_total))

    def set_connected(self, player_id: str, connected: bool) -> None:
        p = self.players.get(player_id)
        if p and not p.is_bot:
            p.connected = connected
            self.updated_at = time.time()

    def set_auto_play(self, player_id: str, enabled: bool) -> Tuple[bool, Optional[str]]:
        p = self.players.get(player_id)
        if not p or p.is_bot:
            return False, "只有真人玩家可以切换 AI 托管"
        target = bool(enabled)
        if p.auto_play == target:
            return True, None
        p.auto_play = target
        if p.auto_play and self.status == "waiting" and self.hand_number == 0 and p.player_id != self.host_id:
            if not p.ready and p.chips >= 1:
                p.ready = True
        self._log(f"🤖 {p.name} {'开启了 AI 托管' if p.auto_play else '已退出 AI 托管'}", "info")
        self.updated_at = time.time()
        return True, None

    def kick_player(self, host_id: str, target_id: str) -> Tuple[bool, Optional[str]]:
        if host_id != self.host_id:
            return False, "只有房主可以移除玩家"
        if target_id == host_id:
            return False, "不能移除自己"
        target = self.players.get(target_id)
        if not target:
            return False, "玩家不存在"
        if target.is_bot:
            return self.remove_bot(target_id)
        if self.status == "playing" and target.connected:
            return False, "对局进行中只能移除离线玩家"
        self.remove_player(target_id)
        return True, None

    def transfer_host(self, host_id: str, target_id: str) -> Tuple[bool, Optional[str]]:
        if host_id != self.host_id:
            return False, "只有房主可以转让房主"
        if target_id == host_id:
            return False, "你已经是房主"
        target = self.players.get(target_id)
        if not target or target.is_bot:
            return False, "只能将房主转让给其他真人玩家"
        old_host = self.players.get(host_id)
        old_name = old_host.name if old_host else "原房主"
        self.host_id = target_id
        self._log(f"👑 {old_name} 将房主转让给了 {target.name}", "info")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return True, None

    def update_rules(self, host_id: str, data: dict) -> Tuple[bool, Optional[str]]:
        if host_id != self.host_id:
            return False, "只有房主可以修改房间规则"
        if self.status == "playing":
            return False, "请等待本局结束后再修改规则"
        cfg = self.config
        if "small_blind" in data:
            cfg.small_blind = max(1, min(1000, int(data["small_blind"])))
        if "big_blind" in data:
            cfg.big_blind = max(cfg.small_blind, min(2000, int(data["big_blind"])))
        else:
            cfg.big_blind = max(cfg.small_blind * 2, cfg.big_blind)
        if "ante" in data:
            cfg.ante = max(0, min(cfg.big_blind, int(data["ante"])))
        if "max_players" in data:
            mp = max(2, min(8, int(data["max_players"])))
            highest_seat = max((p.seat for p in self.players.values()), default=-1)
            if mp >= len(self.players) and mp > highest_seat:
                cfg.max_players = mp
        if "turn_timeout" in data:
            tt = int(data["turn_timeout"])
            cfg.turn_timeout = 0 if tt <= 0 else max(10, min(120, tt))
        if "auto_next_seconds" in data:
            an = int(data["auto_next_seconds"])
            cfg.auto_next_seconds = 0 if an <= 0 else max(10, min(120, an))
        if "ai_speed" in data and str(data["ai_speed"]) in VALID_AI_SPEEDS:
            cfg.ai_speed = str(data["ai_speed"])

        ante_txt = f" / 前注 {cfg.ante}" if cfg.ante > 0 else ""
        self._log(
            f"⚙️ 房主更新规则：盲注 {cfg.small_blind}/{cfg.big_blind}{ante_txt} / "
            f"倒计时 {f'{cfg.turn_timeout}s' if cfg.turn_timeout else '不限时'} / "
            f"人数上限 {cfg.max_players}",
            "info",
        )
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=True)
        self.updated_at = time.time()
        return True, None

    def toggle_ready(self, player_id: str) -> Tuple[bool, Optional[str]]:
        if self.status == "playing":
            return False, "对局进行中无法切换准备状态"
        if self.hand_number > 0:
            return False, "轮次中间无需准备，即将自动开始下一局"
        p = self.players.get(player_id)
        if not p:
            return False, "玩家不存在"
        if p.is_bot:
            return False, "AI 玩家无需准备"
        if p.player_id == self.host_id:
            return False, "房主无需准备，可直接开始"
        if not p.ready and p.chips < 1:
            return False, "筹码已归零，请借款或请房主发放"
        p.ready = not p.ready
        self._log(f"{p.name} {'已准备 ✓' if p.ready else '取消了准备'}", "info")
        self.updated_at = time.time()
        return True, None

    def host_grant_chips(self, host_id: str, amount: int) -> Tuple[bool, Optional[str]]:
        if host_id != self.host_id:
            return False, "只有房主可以给全体玩家发放筹码"
        if self.status == "playing":
            return False, "请等待本局结束后再发放筹码"
        if amount < 10 or amount > 100000:
            return False, "单次发放筹码数额须在 10 ~ 100000 之间"
        host = self.players.get(host_id)
        host_name = host.name if host else "房主"
        recipients = self.ordered_players()
        for p in recipients:
            p.chips += amount
            p.total_in += amount
            if p.is_bot and p.chips >= 1:
                p.ready = True
        self.grant_count += 1
        self.grant_total_per_player += amount
        self.loan_history.append({
            "id": uuid.uuid4().hex[:8],
            "kind": "grant",
            "actor_name": host_name,
            "amount": amount,
            "recipients": len(recipients),
            "ts": int(time.time() * 1000),
        })
        self._log(f"💰 房主 {host_name} 给全体 {len(recipients)} 名玩家每人发放了 {amount} 筹码", "info")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return True, None

    def request_loan(self, borrower_id: str, lender_id: str, amount: int) -> Tuple[bool, Optional[str]]:
        if self.status == "playing":
            return False, "请等待本局结束后再发起借款"
        borrower = self.players.get(borrower_id)
        lender = self.players.get(lender_id)
        if not borrower or borrower.is_bot:
            return False, "无效的借款发起人"
        if not lender or lender.player_id == borrower_id:
            return False, "请选择其他真人玩家作为借款对象"
        if lender.is_bot:
            return False, "不能向机器人借款，请选择其他玩家"
        min_amt = max(10, self.config.big_blind)
        if amount < min_amt or amount > 100000:
            return False, f"借款金额须在 {min_amt} ~ 100000 之间"
        if lender.chips < amount:
            return False, f"{lender.name} 当前筹码不足 {amount}（剩余 {lender.chips}）"
        for ln in self.pending_loans.values():
            if ln["borrower_id"] == borrower_id and ln["lender_id"] == lender_id:
                return False, f"你已向 {lender.name} 发起过借款请求，请等待对方处理"

        loan_id = uuid.uuid4().hex[:8]
        self.pending_loans[loan_id] = {
            "id": loan_id,
            "borrower_id": borrower.player_id,
            "borrower_name": borrower.name,
            "lender_id": lender.player_id,
            "lender_name": lender.name,
            "amount": amount,
            "ts": int(time.time() * 1000),
        }
        self._log(f"🤝 {borrower.name} 向 {lender.name} 请求借款 {amount} 筹码，等待对方确认...", "info")
        self.updated_at = time.time()
        return True, None

    def respond_loan(self, lender_id: str, loan_id: str, accept: bool) -> Tuple[bool, Optional[str]]:
        if self.status == "playing":
            return False, "对局进行中无法处理借款"
        loan = self.pending_loans.get(loan_id)
        if not loan:
            return False, "该借款请求已失效或已被处理"
        if loan["lender_id"] != lender_id:
            return False, "只有出借方本人可以处理该借款请求"

        del self.pending_loans[loan_id]
        borrower = self.players.get(loan["borrower_id"])
        lender = self.players.get(lender_id)
        amount = int(loan["amount"])

        if not accept:
            self._log(f"❌ {loan['lender_name']} 拒绝了 {loan['borrower_name']} 的 {amount} 筹码借款请求", "info")
            self.updated_at = time.time()
            return True, None

        if not borrower or not lender:
            return False, "借款双方已有玩家离场"
        if lender.chips < amount:
            return False, f"你的当前筹码不足 {amount}，无法借出"

        lender.chips -= amount
        lender.lent_total += amount
        borrower.chips += amount
        borrower.borrowed_total += amount
        if lender.chips < 1:
            lender.ready = False

        self.loan_history.append({
            "id": loan_id,
            "kind": "loan",
            "lender_id": lender.player_id,
            "lender_name": lender.name,
            "borrower_id": borrower.player_id,
            "borrower_name": borrower.name,
            "amount": amount,
            "ts": int(time.time() * 1000),
        })
        self._log(f"💸 {lender.name} 借给 {borrower.name} {amount} 筹码", "info")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return True, None

    def settle_iou(
        self,
        actor_id: str,
        from_id: str,
        to_id: str,
        amount: Optional[int] = None,
        mark_only: bool = False,
    ) -> Tuple[bool, Optional[str]]:
        if self.status == "playing" and not mark_only:
            return False, "对局进行中无法用筹码还款，可等待局末或使用线下已结清"
        ledger = self.build_ledger()
        iou = next(
            (x for x in ledger["ious"] if x["from_id"] == from_id and x["to_id"] == to_id),
            None,
        )
        if not iou:
            return False, "当前没有该笔待结清欠款"
        debt = int(iou["amount"])
        pay = debt if amount is None else max(0, min(debt, int(amount)))
        if pay <= 0:
            return False, "无效的结清金额"

        borrower = self.players.get(from_id)
        lender = self.players.get(to_id)
        actor = self.players.get(actor_id)
        actor_name = actor.name if actor else "玩家"

        if mark_only:
            if actor_id not in (to_id, self.host_id):
                return False, "只有债主或房主可以标记已结清"
            self.loan_history.append({
                "id": uuid.uuid4().hex[:8],
                "kind": "repay",
                "mark_only": True,
                "actor_name": actor_name,
                "from_id": from_id,
                "from_name": iou["from_name"],
                "to_id": to_id,
                "to_name": iou["to_name"],
                "amount": pay,
                "ts": int(time.time() * 1000),
            })
            self._log(f"✅ {actor_name} 标记：{iou['from_name']} → {iou['to_name']} {pay} 筹码已线下结清", "info")
            self.updated_at = time.time()
            return True, None

        if actor_id != from_id:
            return False, "只有借款本人可以使用桌面筹码还款"
        if not borrower or not lender:
            return False, "有一方已离场，请使用线下结清标记"
        if borrower.chips < pay:
            return False, f"你的当前筹码不足 {pay}（剩余 {borrower.chips}）"

        borrower.chips -= pay
        borrower.borrowed_total -= pay
        lender.chips += pay
        lender.lent_total -= pay
        if borrower.chips < 1:
            borrower.ready = False

        self.loan_history.append({
            "id": uuid.uuid4().hex[:8],
            "kind": "repay",
            "mark_only": False,
            "actor_name": actor_name,
            "from_id": from_id,
            "from_name": borrower.name,
            "to_id": to_id,
            "to_name": lender.name,
            "amount": pay,
            "ts": int(time.time() * 1000),
        })
        self._log(f"✅ {borrower.name} 使用筹码向 {lender.name} 归还 {pay} 筹码", "info")
        if self.status == "showdown":
            self._refresh_auto_next_hand_deadline(reset=False)
        self.updated_at = time.time()
        return True, None

    def build_ledger(self) -> dict:
        rows = []
        name_by_id: Dict[str, str] = {}
        for p in self.ordered_players():
            name_by_id[p.player_id] = p.name
            rows.append({
                "player_id": p.player_id,
                "name": p.name,
                "is_bot": p.is_bot,
                "is_left": False,
                "chips": p.chips,
                "total_in": p.total_in,
                "borrowed_total": p.borrowed_total,
                "lent_total": p.lent_total,
                "net": p.net_profit,
                "hands_played": p.hands_played,
                "hands_won": p.hands_won,
                "stat_biggest_win": p.stat_biggest_win,
                "stat_royal_flushes": p.stat_royal_flushes,
                "stat_straight_flushes": p.stat_straight_flushes,
                "stat_quads": p.stat_quads,
                "stat_full_houses": p.stat_full_houses,
                "stat_flushes": p.stat_flushes,
                "stat_all_ins": p.stat_all_ins,
                "stat_fold_wins": p.stat_fold_wins,
            })
        for archived in self.left_players_ledger.values():
            name_by_id[archived["player_id"]] = archived["name"]
            rows.append(dict(archived))
        rows.sort(key=lambda r: (r["is_left"], -r["net"], -r["chips"]))

        pair_debt: Dict[Tuple[str, str], int] = {}
        for ev in self.loan_history:
            kind = ev.get("kind")
            if kind == "loan":
                b_id, l_id = ev["borrower_id"], ev["lender_id"]
                name_by_id.setdefault(b_id, ev["borrower_name"])
                name_by_id.setdefault(l_id, ev["lender_name"])
                pair_debt[(b_id, l_id)] = pair_debt.get((b_id, l_id), 0) + int(ev["amount"])
            elif kind == "repay":
                f_id, t_id = ev["from_id"], ev["to_id"]
                name_by_id.setdefault(f_id, ev["from_name"])
                name_by_id.setdefault(t_id, ev["to_name"])
                pair_debt[(f_id, t_id)] = pair_debt.get((f_id, t_id), 0) - int(ev["amount"])

        visited_pairs = set()
        ious = []
        for (a, b) in list(pair_debt.keys()):
            key = (a, b) if a < b else (b, a)
            if key in visited_pairs:
                continue
            visited_pairs.add(key)
            u, v = key
            diff = pair_debt.get((u, v), 0) - pair_debt.get((v, u), 0)
            if diff > 0:
                ious.append({"from_id": u, "from_name": name_by_id.get(u, u), "to_id": v, "to_name": name_by_id.get(v, v), "amount": diff})
            elif diff < 0:
                ious.append({"from_id": v, "from_name": name_by_id.get(v, v), "to_id": u, "to_name": name_by_id.get(u, u), "amount": -diff})
        ious.sort(key=lambda x: -x["amount"])

        titles = []
        if rows:
            top_mvp = max(rows, key=lambda r: r["net"])
            if top_mvp["net"] > 0:
                titles.append({"player_id": top_mvp["player_id"], "badge": "🏆 全场MVP", "name": top_mvp["name"], "detail": f"+{top_mvp['net']}"})
            top_pot = max(rows, key=lambda r: r.get("stat_biggest_win", 0))
            if top_pot.get("stat_biggest_win", 0) > 0:
                titles.append({"player_id": top_pot["player_id"], "badge": "💰 最大赢池", "name": top_pot["name"], "detail": f"+{top_pot['stat_biggest_win']}"})

            top_rf = max(rows, key=lambda r: r.get("stat_royal_flushes", 0))
            top_sf = max(rows, key=lambda r: r.get("stat_straight_flushes", 0))
            top_q = max(rows, key=lambda r: r.get("stat_quads", 0))
            top_fh = max(rows, key=lambda r: r.get("stat_full_houses", 0))
            top_fl = max(rows, key=lambda r: r.get("stat_flushes", 0))
            if top_rf.get("stat_royal_flushes", 0) > 0:
                titles.append({"player_id": top_rf["player_id"], "badge": "👑 皇家传说", "name": top_rf["name"], "detail": f"{top_rf['stat_royal_flushes']} 次"})
            elif top_sf.get("stat_straight_flushes", 0) > 0:
                titles.append({"player_id": top_sf["player_id"], "badge": "🌟 同花顺欧皇", "name": top_sf["name"], "detail": f"{top_sf['stat_straight_flushes']} 次"})
            elif top_q.get("stat_quads", 0) > 0:
                titles.append({"player_id": top_q["player_id"], "badge": "💣 四条霸主", "name": top_q["name"], "detail": f"{top_q['stat_quads']} 次"})
            elif top_fh.get("stat_full_houses", 0) > 0:
                titles.append({"player_id": top_fh["player_id"], "badge": "🏠 葫芦达人", "name": top_fh["name"], "detail": f"{top_fh['stat_full_houses']} 次"})
            elif top_fl.get("stat_flushes", 0) > 0:
                titles.append({"player_id": top_fl["player_id"], "badge": "♦️ 同花收割机", "name": top_fl["name"], "detail": f"{top_fl['stat_flushes']} 次"})

            top_ai = max(rows, key=lambda r: r.get("stat_all_ins", 0))
            if top_ai.get("stat_all_ins", 0) >= 2:
                titles.append({"player_id": top_ai["player_id"], "badge": "🔥 全压狂人", "name": top_ai["name"], "detail": f"{top_ai['stat_all_ins']} 次"})
            top_fw = max(rows, key=lambda r: r.get("stat_fold_wins", 0))
            if top_fw.get("stat_fold_wins", 0) >= 2:
                titles.append({"player_id": top_fw["player_id"], "badge": "🎭 施压大师", "name": top_fw["name"], "detail": f"逼弃 {top_fw['stat_fold_wins']} 局"})
            low_net = min(rows, key=lambda r: r["net"])
            if low_net["net"] < 0 and len(rows) >= 2:
                titles.append({"player_id": low_net["player_id"], "badge": "💸 慈善大使", "name": low_net["name"], "detail": f"{low_net['net']}"})

        return {
            "hand_number": self.hand_number,
            "grant_count": self.grant_count,
            "grant_total_per_player": self.grant_total_per_player,
            "players": rows,
            "ious": ious,
            "titles": titles,
            "events": self.loan_history[-20:][::-1],
        }

    def active_players(self) -> List[Player]:
        return [p for p in self.ordered_players() if p.is_active_in_hand]

    def can_start(self) -> Tuple[bool, Optional[str]]:
        if self.status == "playing":
            return False, "对局正在进行中"
        eligible = [p for p in self.ordered_players() if p.chips >= 1]
        if len(eligible) < 2:
            return False, "至少需要 2 名有筹码的玩家才能开始"
        if self.hand_number == 0:
            unready = [
                p.name for p in eligible
                if not p.is_bot and p.player_id != self.host_id and not p.ready
            ]
            if unready:
                return False, f"等待玩家准备：{'、'.join(unready)}"
        return True, None

    def _pay_chips(self, player: Player, amount: int, is_ante: bool = False) -> int:
        paid = max(0, min(player.chips, amount))
        player.chips -= paid
        player.bet_total += paid
        if is_ante:
            player.ante_paid += paid
        else:
            player.street_bet += paid
        self.pot += paid
        if player.chips == 0 and player.in_hand:
            player.all_in = True
        return paid

    def _next_seat_in(self, seats: List[int], after_seat: int) -> int:
        higher = [s for s in seats if s > after_seat]
        return higher[0] if higher else seats[0]

    def start_hand(self) -> Tuple[bool, Optional[str]]:
        ok, err = self.can_start()
        if not ok:
            return False, err

        self.hand_number += 1
        self.status = "playing"
        self.street = "preflop"
        self.auto_next_hand_deadline = None
        self.auto_next_paused = False
        self.pause_request_event = None
        self.bot_chat_count_this_hand = 0
        self.pot = 0
        self.current_bet = 0
        self.last_full_raise = self.config.big_blind
        self.community_cards = []
        self.acted_this_street = set()
        self.acted_since_full_raise = set()
        self.in_runout = False
        self.runout_reveal = False
        self.last_result = None
        self.last_action_event = None
        self.last_street_event = None
        self._orphan_bets = []

        self.deck = create_deck()
        participants: List[Player] = []
        for p in self.ordered_players():
            p.reset_for_new_hand()
            if p.chips >= 1:
                p.in_hand = True
                p.hands_played += 1
                p.cards = [self.deck.pop(), self.deck.pop()]
                participants.append(p)

        seats = [p.seat for p in participants]
        by_seat = {p.seat: p for p in participants}

        if self.hand_number == 1 or self.dealer_seat < 0:
            self.dealer_seat = random.choice(seats)
        else:
            self.dealer_seat = self._next_seat_in(seats, self.dealer_seat)

        # 确定 SB / BB / 翻牌前首行动者
        n = len(participants)
        if n == 2:
            # 单挑规则：庄家=小盲(SB)且翻牌前先行动；另一位=大盲(BB)且翻牌后先行动
            self.sb_seat = self.dealer_seat
            self.bb_seat = self._next_seat_in(seats, self.dealer_seat)
            first_actor_seat = self.sb_seat
            by_seat[self.sb_seat].position_tag = "D/SB"
            by_seat[self.bb_seat].position_tag = "BB"
        else:
            self.sb_seat = self._next_seat_in(seats, self.dealer_seat)
            self.bb_seat = self._next_seat_in(seats, self.sb_seat)
            first_actor_seat = self._next_seat_in(seats, self.bb_seat)
            by_seat[self.dealer_seat].position_tag = "D"
            by_seat[self.sb_seat].position_tag = "SB"
            by_seat[self.bb_seat].position_tag = "BB"
            utg_seat = first_actor_seat
            if utg_seat not in (self.dealer_seat, self.sb_seat, self.bb_seat):
                by_seat[utg_seat].position_tag = "UTG"

        # 扣前注（若开启）
        if self.config.ante > 0:
            for p in participants:
                paid_ante = self._pay_chips(p, self.config.ante, is_ante=True)
                p.record_action("preflop", f"前注 {paid_ante}", paid_ante, set_round_label=False)

        # 扣小盲与大盲
        sb_player = by_seat[self.sb_seat]
        bb_player = by_seat[self.bb_seat]
        sb_paid = self._pay_chips(sb_player, self.config.small_blind)
        sb_player.record_action("preflop", f"小盲 {sb_paid}", sb_paid, set_round_label=True)
        bb_paid = self._pay_chips(bb_player, self.config.big_blind)
        bb_player.record_action("preflop", f"大盲 {bb_paid}", bb_paid, set_round_label=True)

        self.current_bet = self.config.big_blind
        self.last_full_raise = self.config.big_blind
        self._emit_street("preflop", 0)

        # 检查是否因盲注/前注全员全压（极端短码桌）
        can_act = [p for p in participants if not p.all_in]
        if len(can_act) <= 1 and all(p.street_bet >= self.current_bet or p.all_in for p in participants):
            # 若唯一可行动者是 BB 且已自动匹配，若其他人全 all-in 则可直接 runout
            others_all_in = all(p.all_in for p in participants if p.player_id != (can_act[0].player_id if can_act else ""))
            if others_all_in and (not can_act or can_act[0].street_bet >= self.current_bet):
                self._start_runout()
                self._log(f"第 {self.hand_number} 局开始：盲注后直接全压开牌跑牌！", "system")
                self.updated_at = time.time()
                return True, None

        # 找到从 first_actor_seat 起的第一个非 all-in 玩家
        first_actor = self._find_next_actor_from(first_actor_seat, include_start=True)
        if not first_actor:
            self._start_runout()
        else:
            self.current_turn_id = first_actor.player_id
            self._reset_turn_deadline()

        d_name = by_seat[self.dealer_seat].name
        ante_msg = f"（前注 {self.config.ante}）" if self.config.ante > 0 else ""
        self._log(
            f"第 {self.hand_number} 局开始：{d_name} 坐庄，盲注 {self.config.small_blind}/{self.config.big_blind}{ante_msg}，"
            f"{sb_player.name} 小盲 / {bb_player.name} 大盲",
            "system",
        )
        self.updated_at = time.time()
        return True, None

    def _find_next_actor_from(self, start_seat: int, include_start: bool = False) -> Optional[Player]:
        candidates = [p for p in self.active_players() if not p.all_in]
        if not candidates:
            return None
        if include_start:
            order = [p for p in candidates if p.seat >= start_seat] + [p for p in candidates if p.seat < start_seat]
        else:
            order = [p for p in candidates if p.seat > start_seat] + [p for p in candidates if p.seat <= start_seat]
        return order[0] if order else None

    def to_call(self, player: Player) -> int:
        if not player.is_active_in_hand or player.all_in:
            return 0
        return max(0, self.current_bet - player.street_bet)

    def can_player_raise(self, player: Player) -> bool:
        if self.status != "playing" or self.in_runout or self.current_turn_id != player.player_id:
            return False
        if not player.is_active_in_hand or player.all_in:
            return False
        if player.player_id in self.acted_since_full_raise:
            return False
        max_total = player.street_bet + player.chips
        return max_total > self.current_bet

    def raise_bounds(self, player: Player) -> Tuple[int, int]:
        """返回 (min_raise_to, max_raise_to)，均为本街总下注额。"""
        max_to = player.street_bet + player.chips
        if self.current_bet == 0:
            min_to = self.config.big_blind
        else:
            min_to = self.current_bet + self.last_full_raise
        return (min(min_to, max_to), max_to)

    def raise_presets(self, player: Player) -> List[dict]:
        """返回快捷下注/加注按钮列表（最小、1/2池、3/4池、满池、全压）。"""
        if not self.can_player_raise(player):
            return []
        min_to, max_to = self.raise_bounds(player)
        call_amt = self.to_call(player)
        pot_after_call = self.pot + call_amt
        is_bet = self.current_bet == 0
        base_verb = "下注" if is_bet else "加注"

        candidates: List[Tuple[str, int]] = []
        candidates.append(("最小" if is_bet else "最小加注", min_to))
        for label, frac in (("½ 底池", 0.5), ("¾ 底池", 0.75), ("满池", 1.0)):
            val = self.current_bet + max(self.config.big_blind, int(round(pot_after_call * frac)))
            # 按小盲取整更顺眼
            step = max(1, self.config.small_blind)
            val = int(round(val / step) * step)
            if min_to < val < max_to:
                candidates.append((label, val))
        candidates.append(("全压 All-in", max_to))

        seen_vals = set()
        out = []
        for label, val in candidates:
            if val in seen_vals or val <= self.current_bet:
                continue
            seen_vals.add(val)
            out.append({
                "label": label,
                "target": val,
                "added": val - player.street_bet,
                "is_all_in": val == max_to,
                "verb": base_verb,
            })
        return out

    def action_fold(self, player_id: str, is_timeout: bool = False) -> Tuple[bool, Optional[str]]:
        if self.status != "playing" or self.in_runout:
            return False, "当前不在可行动阶段"
        if self.current_turn_id != player_id:
            return False, "还没轮到你行动"
        p = self.players.get(player_id)
        if not p or not p.is_active_in_hand:
            return False, "当前无法弃牌"

        p.folded = True
        seat = p.seat
        label = "超时弃牌" if is_timeout else "弃牌"
        p.record_action(self.street, label, 0, set_round_label=True)
        self._emit_action(p, "fold", f"⏰ {label}" if is_timeout else "弃牌 ✕")
        self._log(f"{'⏰ ' if is_timeout else ''}{p.name} {label}", "fold")

        self.acted_this_street.add(p.player_id)
        self.acted_since_full_raise.add(p.player_id)
        self._after_player_action(seat)
        self.updated_at = time.time()
        return True, None

    def action_timeout(self, player_id: str) -> Tuple[bool, Optional[str]]:
        """超时处理：若可免费过牌则自动过牌，否则自动弃牌（符合主流扑克平台规则）。"""
        p = self.players.get(player_id)
        if not p or self.current_turn_id != player_id:
            return False, "已非该玩家回合"
        if self.to_call(p) == 0:
            return self.action_check(player_id, is_timeout=True)
        return self.action_fold(player_id, is_timeout=True)

    def action_check(self, player_id: str, is_timeout: bool = False) -> Tuple[bool, Optional[str]]:
        if self.status != "playing" or self.in_runout:
            return False, "当前不在可行动阶段"
        if self.current_turn_id != player_id:
            return False, "还没轮到你行动"
        p = self.players.get(player_id)
        if not p or not p.is_active_in_hand:
            return False, "当前无法过牌"
        if self.to_call(p) > 0:
            return False, f"需要跟注 {self.to_call(p)}，不能过牌"

        label = "超时过牌" if is_timeout else "过牌"
        p.record_action(self.street, label, 0, set_round_label=True)
        self._emit_action(p, "check", f"⏰ {label}" if is_timeout else "过牌 · Check")
        self._log(f"{p.name} {label}", "action")

        self.acted_this_street.add(p.player_id)
        self.acted_since_full_raise.add(p.player_id)
        self._after_player_action(p.seat)
        self.updated_at = time.time()
        return True, None

    def action_call(self, player_id: str) -> Tuple[bool, Optional[str]]:
        if self.status != "playing" or self.in_runout:
            return False, "当前不在可行动阶段"
        if self.current_turn_id != player_id:
            return False, "还没轮到你行动"
        p = self.players.get(player_id)
        if not p or not p.is_active_in_hand:
            return False, "当前无法跟注"

        need = self.to_call(p)
        if need == 0:
            return self.action_check(player_id)

        paid = self._pay_chips(p, need)
        if self.street == "preflop":
            p.entered_voluntarily = True
        if p.all_in:
            p.stat_all_ins += 1
            p.record_action(self.street, f"全压跟注 {paid}", paid, set_round_label=True)
            self._emit_action(p, "all_in", f"全压 🔥 +{paid}", paid)
            self._log(f"{p.name} 全压跟注 {paid}", "bet")
        else:
            p.record_action(self.street, f"跟注 {paid}", paid, set_round_label=True)
            self._emit_action(p, "call", f"跟注 +{paid}", paid)
            self._log(f"{p.name} 跟注 {paid}", "bet")

        self.acted_this_street.add(p.player_id)
        self.acted_since_full_raise.add(p.player_id)
        self._after_player_action(p.seat)
        self.updated_at = time.time()
        return True, None

    def action_raise(self, player_id: str, target_bet: int) -> Tuple[bool, Optional[str]]:
        """下注或加注到本街总额 target_bet。"""
        if self.status != "playing" or self.in_runout:
            return False, "当前不在可行动阶段"
        if self.current_turn_id != player_id:
            return False, "还没轮到你行动"
        p = self.players.get(player_id)
        if not p or not p.is_active_in_hand:
            return False, "当前无法加注"
        if not self.can_player_raise(p):
            return False, "当前不能继续加注（可跟注或弃牌）"

        min_to, max_to = self.raise_bounds(p)
        if target_bet > max_to:
            target_bet = max_to
        if target_bet <= self.current_bet:
            return False, f"下注额须大于当前最高注 {self.current_bet}"
        is_all_in = (target_bet == max_to)
        if target_bet < min_to and not is_all_in:
            return False, f"最小须加注至 {min_to}"

        prev_bet = self.current_bet
        raise_delta = target_bet - prev_bet
        is_full_raise = (raise_delta >= self.last_full_raise)
        need = target_bet - p.street_bet
        paid = self._pay_chips(p, need)

        p.raises_this_hand += 1
        if self.street == "preflop":
            p.entered_voluntarily = True
            p.raised_preflop = True

        self.current_bet = target_bet
        if is_full_raise:
            self.last_full_raise = raise_delta
            self.acted_this_street = {p.player_id}
            self.acted_since_full_raise = {p.player_id}
        else:
            # 短码全压未满最小加注额：要求尚未匹配者跟注/弃牌，但不重开已行动者的加注权
            self.acted_this_street = {p.player_id}
            self.acted_since_full_raise.add(p.player_id)

        was_open_bet = (prev_bet == 0)
        if p.all_in:
            p.stat_all_ins += 1
            lbl = f"全压 {target_bet}"
            p.record_action(self.street, lbl, paid, set_round_label=True)
            self._emit_action(p, "all_in", f"全压 🔥 {target_bet}", paid)
            self._log(f"{p.name} 全压至 {target_bet}（投入 {paid}）", "bet")
        elif was_open_bet:
            lbl = f"下注 {target_bet}"
            p.record_action(self.street, lbl, paid, set_round_label=True)
            self._emit_action(p, "bet", f"下注 {target_bet}", paid)
            self._log(f"{p.name} 下注 {target_bet}", "bet")
        else:
            lbl = f"加注至 {target_bet}"
            p.record_action(self.street, lbl, paid, set_round_label=True)
            self._emit_action(p, "raise", f"加注至 {target_bet}", paid)
            self._log(f"{p.name} 加注至 {target_bet}（追加 {paid}）", "bet")

        self._after_player_action(p.seat)
        self.updated_at = time.time()
        return True, None

    def action_show_cards(self, player_id: str) -> Tuple[bool, Optional[str]]:
        """非摊牌结束（其余人全弃牌）时，赢家可主动「亮牌」展示底牌。"""
        if self.status != "showdown" or not self.last_result:
            return False, "当前不在局末结算阶段"
        p = self.players.get(player_id)
        if not p or not p.in_hand or not p.cards:
            return False, "你本局没有可展示的手牌"
        if p.revealed_cards:
            return True, None
        p.revealed_cards = True
        lv, _, h_name, best_cards = evaluate_best_hand(p.cards + self.community_cards)
        label = h_name if self.community_cards else preflop_hand_label(p.cards)
        self._log(f"🃏 {p.name} 主动亮牌：{label}（{' '.join(c.to_dict()['symbol'] + c.to_dict()['label'] for c in p.cards)}）", "info")
        # 同步刷新 last_result 里的 showdown_hands 展示标记
        for row in self.last_result.get("showdown_hands") or []:
            if row["player_id"] == player_id:
                row["revealed"] = True
                row["cards"] = [c.to_dict() for c in p.cards]
                row["hand_name"] = label
                row["hand_level"] = lv
                row["best_card_ids"] = [c.id for c in best_cards]
        if self.last_result.get("fold_winner_id") == player_id:
            self.last_result["winner_revealed_cards"] = True
            for w in self.last_result.get("winners") or []:
                if w["player_id"] == player_id:
                    w["hand_name"] = label
        self.updated_at = time.time()
        return True, None

    def _after_player_action(self, last_seat: int) -> None:
        active = self.active_players()
        if len(active) <= 1:
            self._finish_hand_by_last_standing()
            return

        # 仍在局且未 all-in 的玩家
        can_act = [p for p in active if not p.all_in]
        pending = [
            p for p in can_act
            if p.street_bet < self.current_bet or p.player_id not in self.acted_this_street
        ]

        if not pending:
            # 本街下注已闭合
            if self.street == "river":
                self._finish_hand_by_showdown()
                return
            if len(can_act) <= 1:
                self._start_runout()
                return
            self._advance_street()
            return

        nxt = self._find_next_actor_from(last_seat, include_start=False)
        if not nxt:
            if self.street == "river":
                self._finish_hand_by_showdown()
            else:
                self._start_runout()
            return
        self.current_turn_id = nxt.player_id
        self._reset_turn_deadline()

    def _deal_next_community_cards(self) -> Tuple[str, int]:
        if self.street == "preflop":
            self.street = "flop"
            if self.deck:
                self.deck.pop()  # 切牌/烧牌
            new_cards = [self.deck.pop(), self.deck.pop(), self.deck.pop()]
            self.community_cards.extend(new_cards)
            self._log(
                "🃏 翻牌 Flop：" + " ".join(SUIT_SYMBOLS[c.suit] + RANK_LABELS[c.rank] for c in new_cards),
                "system",
            )
            return ("flop", 3)
        if self.street == "flop":
            self.street = "turn"
            if self.deck:
                self.deck.pop()
            c = self.deck.pop()
            self.community_cards.append(c)
            self._log(f"🃏 转牌 Turn：{SUIT_SYMBOLS[c.suit]}{RANK_LABELS[c.rank]}", "system")
            return ("turn", 1)
        if self.street == "turn":
            self.street = "river"
            if self.deck:
                self.deck.pop()
            c = self.deck.pop()
            self.community_cards.append(c)
            self._log(f"🃏 河牌 River：{SUIT_SYMBOLS[c.suit]}{RANK_LABELS[c.rank]}", "system")
            return ("river", 1)
        return (self.street, 0)

    def _advance_street(self) -> None:
        self.current_bet = 0
        self.last_full_raise = self.config.big_blind
        self.acted_this_street = set()
        self.acted_since_full_raise = set()
        for p in self.players.values():
            p.street_bet = 0
            if p.is_active_in_hand and not p.all_in:
                p.round_action = ""

        street, count_new = self._deal_next_community_cards()
        self._emit_street(street, count_new)

        # 翻牌后每街均从庄家顺时针第一个在局未 all-in 玩家开始
        first_actor = self._find_next_actor_from(self.dealer_seat, include_start=False)
        if not first_actor:
            self._start_runout()
            return
        self.current_turn_id = first_actor.player_id
        self._reset_turn_deadline()

    def _start_runout(self) -> None:
        """进入全压电视扑克亮牌跑牌模式，由服务端分拍调用 advance_runout_step() 逐街发牌。"""
        self.in_runout = True
        self.runout_reveal = True
        self.current_turn_id = None
        self._reset_turn_deadline()
        # 立即退回未跟注的超额筹码，避免跑牌时底池虚高
        self._refund_uncalled_excess_live()
        self._log("🔥 全员全压锁定！亮出底牌，逐街发出剩余公共牌...", "system")

    def _refund_uncalled_excess_live(self) -> None:
        all_contrib = [(p.player_id, p.bet_total - p.ante_paid, p) for p in self.ordered_players() if p.in_hand and (p.bet_total - p.ante_paid) > 0]
        if hasattr(self, "_orphan_bets"):
            for oid, o_ante, o_total in self._orphan_bets:
                if o_total - o_ante > 0:
                    all_contrib.append((oid, o_total - o_ante, None))
        if not all_contrib:
            return
        all_contrib.sort(key=lambda x: x[1], reverse=True)
        if len(all_contrib) == 1:
            top_pid, top_amt, top_p = all_contrib[0]
            if top_p and top_amt > 0:
                top_p.chips += top_amt
                top_p.bet_total -= top_amt
                top_p.street_bet = max(0, top_p.street_bet - top_amt)
                self.pot -= top_amt
            return
        top_pid, top_amt, top_p = all_contrib[0]
        second_amt = all_contrib[1][1]
        if top_amt > second_amt and top_p:
            excess = top_amt - second_amt
            top_p.chips += excess
            top_p.bet_total -= excess
            top_p.street_bet = max(0, top_p.street_bet - excess)
            self.pot -= excess
            self._log(f"↩ 退回 {top_p.name} 未跟注筹码 {excess}", "info")

    def advance_runout_step(self) -> bool:
        """在 runout 模式下推进下一条街（flop -> turn -> river -> showdown）。返回是否产生状态变化。"""
        if self.status != "playing" or not self.in_runout:
            return False
        if self.street in ("preflop", "flop", "turn"):
            street, count_new = self._deal_next_community_cards()
            self._emit_street(street, count_new)
            self.updated_at = time.time()
            return True
        # 已到 river，进行最终摊牌
        self.in_runout = False
        self._finish_hand_by_showdown()
        self.updated_at = time.time()
        return True

    def _compute_side_pots(self) -> Tuple[List[dict], Optional[Tuple[str, int]]]:
        """
        基于各玩家本局投入（将前注作为死钱放入主池）精确计算主池与多层边池。
        返回 (pots, uncalled_refund=(player_id, amount) | None)。
        """
        contributors: List[Tuple[str, int, bool]] = []  # (pid, non_ante_bet, is_active)
        dead_antes = 0
        for p in self.ordered_players():
            if not p.in_hand:
                continue
            dead_antes += p.ante_paid
            non_ante = max(0, p.bet_total - p.ante_paid)
            if non_ante > 0:
                contributors.append((p.player_id, non_ante, p.is_active_in_hand))
        if hasattr(self, "_orphan_bets"):
            for oid, o_ante, o_total in self._orphan_bets:
                dead_antes += o_ante
                non_ante = max(0, o_total - o_ante)
                if non_ante > 0:
                    contributors.append((oid, non_ante, False))

        active_ids = [p.player_id for p in self.active_players()]
        if not contributors:
            if dead_antes > 0 and active_ids:
                return ([{"label": "主池", "amount": dead_antes, "cap": 0, "eligible_ids": active_ids}], None)
            return ([], None)

        levels = sorted({amt for _, amt, _ in contributors})
        pots: List[dict] = []
        uncalled_refund: Optional[Tuple[str, int]] = None
        prev = 0
        for lvl in levels:
            slice_amt = lvl - prev
            prev = lvl
            layer_payers = [(pid, act) for pid, amt, act in contributors if amt >= lvl]
            amount = slice_amt * len(layer_payers)
            if amount <= 0:
                continue
            if len(layer_payers) == 1:
                uncalled_refund = (layer_payers[0][0], amount)
                continue
            eligible = [pid for pid, act in layer_payers if act]
            if not eligible:
                # 若本层所有出资者均已弃牌，则归仍在局的最高投入玩家
                eligible = list(active_ids)
            label = "主池" if not pots else f"边池 {len(pots)}"
            pots.append({
                "label": label,
                "amount": amount,
                "cap": lvl,
                "eligible_ids": eligible,
            })

        if dead_antes > 0:
            if pots:
                pots[0]["amount"] += dead_antes
            else:
                pots.append({"label": "主池", "amount": dead_antes, "cap": 0, "eligible_ids": active_ids})
        return (pots, uncalled_refund)

    def _finish_hand_by_last_standing(self) -> None:
        active = self.active_players()
        winner = active[0] if active else None
        if not winner:
            self._end_hand_cleanup()
            return

        # 计算并先退回未跟注超额部分，使底池金额与赢家净盈亏更清晰真实
        self._refund_uncalled_excess_live()
        award = self.pot
        winner.chips += award
        winner.hands_won += 1
        winner.stat_fold_wins += 1
        net_gain = award - winner.bet_total
        if net_gain > winner.stat_biggest_win:
            winner.stat_biggest_win = net_gain

        self._log(f"🏆 其余玩家均已弃牌，{winner.name} 赢得底池 {award}！", "win")

        showdown_rows = []
        for p in self.ordered_players():
            if not p.in_hand:
                continue
            is_w = p.player_id == winner.player_id
            won = award if is_w else 0
            showdown_rows.append({
                "player_id": p.player_id,
                "name": p.name,
                "is_bot": p.is_bot,
                "is_winner": is_w,
                "status_label": "对手全弃" if is_w else "已弃牌",
                "revealed": False,
                "cards": None,
                "hand_name": "未亮牌" if is_w else "已盖牌",
                "hand_level": 0,
                "best_card_ids": [],
                "bet_total": p.bet_total,
                "won": won,
                "net": won - p.bet_total,
                "comment_tag": "🎭 施压拿下" if is_w else "",
                "comment_tone": "gold" if is_w else "muted",
            })
        showdown_rows.sort(key=lambda r: (not r["is_winner"], -r["net"]))

        self.last_result = {
            "hand_number": self.hand_number,
            "reason": "其余玩家已弃牌",
            "pot": award,
            "won_by_fold": True,
            "fold_winner_id": winner.player_id,
            "winner_revealed_cards": False,
            "winners": [{
                "player_id": winner.player_id,
                "name": winner.name,
                "won": award,
                "hand_name": "未亮牌",
            }],
            "side_pots": [],
            "showdown_hands": showdown_rows,
            "show_all_cards": False,
        }
        self._end_hand_cleanup()

    def _finish_hand_by_showdown(self) -> None:
        active = self.active_players()
        if not active:
            self._end_hand_cleanup()
            return

        # 若不足5张公共牌（极端异常兜底），补齐至5张
        while len(self.community_cards) < 5 and self.deck:
            self.community_cards.append(self.deck.pop())

        pots, uncalled_refund = self._compute_side_pots()
        if uncalled_refund:
            r_pid, r_amt = uncalled_refund
            rp = self.players.get(r_pid)
            if rp:
                rp.chips += r_amt
                rp.bet_total -= r_amt
                self.pot -= r_amt
                self._log(f"↩ 退回 {rp.name} 未跟注筹码 {r_amt}", "info")

        if not pots and self.pot > 0:
            pots = [{"label": "主池", "amount": self.pot, "cap": 0, "eligible_ids": [p.player_id for p in active]}]

        # 预评估所有在局玩家的最佳 5 张牌
        eval_map: Dict[str, Tuple[int, Tuple[int, ...], str, List[Card]]] = {}
        for p in active:
            eval_map[p.player_id] = evaluate_best_hand(p.cards + self.community_cards)

        gains: Dict[str, int] = {}
        side_pot_results: List[dict] = []
        overall_winner_ids: set[str] = set()
        winning_best_card_ids: set[str] = set()
        max_seats = self.config.max_players

        for pt in pots:
            eligible_players = [p for p in active if p.player_id in pt["eligible_ids"]]
            if not eligible_players:
                eligible_players = list(active)
            best_key = max((eval_map[p.player_id][0], eval_map[p.player_id][1]) for p in eligible_players)
            pot_winners = [p for p in eligible_players if (eval_map[p.player_id][0], eval_map[p.player_id][1]) == best_key]
            # 奇筹码按官方规则分配给庄家左手边顺时针最近的赢家
            pot_winners.sort(key=lambda p: (p.seat - self.dealer_seat - 1) % max_seats)

            share = pt["amount"] // len(pot_winners)
            remainder = pt["amount"] % len(pot_winners)
            for idx, w in enumerate(pot_winners):
                gain = share + (1 if idx < remainder else 0)
                w.chips += gain
                gains[w.player_id] = gains.get(w.player_id, 0) + gain
                overall_winner_ids.add(w.player_id)
                winning_best_card_ids.update(c.id for c in eval_map[w.player_id][3])
            side_pot_results.append({
                "label": pt["label"],
                "amount": pt["amount"],
                "winners": [w.name for w in pot_winners],
            })

        winner_entries = []
        for p in self.ordered_players():
            if p.player_id in overall_winner_ids:
                p.hands_won += 1
                lv, _, h_name, _ = eval_map[p.player_id]
                won_amt = gains.get(p.player_id, 0)
                net_gain = won_amt - p.bet_total
                if net_gain > p.stat_biggest_win:
                    p.stat_biggest_win = net_gain
                winner_entries.append({
                    "player_id": p.player_id,
                    "name": p.name,
                    "won": won_amt,
                    "hand_name": h_name,
                    "hand_level": lv,
                })
        winner_entries.sort(key=lambda x: -x["won"])

        # 组装全员摊牌结果行（在局者亮牌，已弃牌者盖牌）
        showdown_rows = []
        for p in self.ordered_players():
            if not p.in_hand:
                continue
            is_w = p.player_id in overall_winner_ids
            won = gains.get(p.player_id, 0)
            if not p.folded:
                lv, _, h_name, best_five = eval_map[p.player_id]
                comment_tag = ""
                comment_tone = "muted"
                if is_w:
                    if lv >= 9:
                        comment_tag = "👑 天神下凡"
                        comment_tone = "gold"
                    elif lv >= 7:
                        comment_tag = "🔥 巨兽收割"
                        comment_tone = "gold"
                    elif len(winner_entries) > 1:
                        comment_tag = "🤝 平分底池"
                        comment_tone = "blue"
                    else:
                        comment_tag = "🏆 摊牌胜出"
                        comment_tone = "gold"
                elif lv >= 6:
                    comment_tag = "💔 冤家大牌"
                    comment_tone = "red"
                elif p.all_in:
                    comment_tag = "🎲 跑马落败"
                    comment_tone = "muted"
                showdown_rows.append({
                    "player_id": p.player_id,
                    "name": p.name,
                    "is_bot": p.is_bot,
                    "is_winner": is_w,
                    "status_label": "本局胜出" if is_w else "摊牌落败",
                    "revealed": True,
                    "cards": [c.to_dict() for c in p.cards],
                    "hand_name": h_name,
                    "hand_level": lv,
                    "best_card_ids": [c.id for c in best_five],
                    "bet_total": p.bet_total,
                    "won": won,
                    "net": won - p.bet_total,
                    "comment_tag": comment_tag,
                    "comment_tone": comment_tone,
                })
            else:
                showdown_rows.append({
                    "player_id": p.player_id,
                    "name": p.name,
                    "is_bot": p.is_bot,
                    "is_winner": False,
                    "status_label": "已弃牌",
                    "revealed": False,
                    "cards": None,
                    "hand_name": "已盖牌",
                    "hand_level": 0,
                    "best_card_ids": [],
                    "bet_total": p.bet_total,
                    "won": 0,
                    "net": -p.bet_total,
                    "comment_tag": "",
                    "comment_tone": "muted",
                })
        showdown_rows.sort(key=lambda r: (not r["is_winner"], not r["revealed"], -r["net"]))

        if len(side_pot_results) > 1:
            sp_desc = "；".join(f"{sp['label']} {sp['amount']}→{'/'.join(sp['winners'])}" for sp in side_pot_results)
            self._log(f"🏆 摊牌分池结算：{sp_desc}", "win")
        else:
            names = "、".join(w["name"] for w in winner_entries)
            self._log(f"🏆 摊牌结算：{names} 凭借【{winner_entries[0]['hand_name']}】赢得底池 {self.pot}！", "win")

        self.last_result = {
            "hand_number": self.hand_number,
            "reason": "河牌摊牌比大小",
            "pot": self.pot,
            "won_by_fold": False,
            "fold_winner_id": None,
            "winner_revealed_cards": True,
            "winners": winner_entries,
            "winning_best_card_ids": sorted(winning_best_card_ids),
            "side_pots": side_pot_results if len(side_pot_results) > 1 else [],
            "showdown_hands": showdown_rows,
            "show_all_cards": True,
        }
        self._end_hand_cleanup()

    def _update_profiles_and_moods(self) -> None:
        winner_ids = set()
        if self.last_result and self.last_result.get("winners"):
            winner_ids = {w["player_id"] for w in self.last_result["winners"]}
        showdown_map = {r["player_id"]: r for r in ((self.last_result or {}).get("showdown_hands") or [])}

        for p in self.players.values():
            if p.in_hand:
                if p.entered_voluntarily:
                    p.vpip_hands += 1
                if p.raised_preflop:
                    p.pfr_hands += 1
                row = showdown_map.get(p.player_id)
                if row and row.get("revealed"):
                    lv = int(row.get("hand_level", 0))
                    if lv == 10:
                        p.stat_royal_flushes += 1
                    elif lv == 9:
                        p.stat_straight_flushes += 1
                    elif lv == 8:
                        p.stat_quads += 1
                    elif lv == 7:
                        p.stat_full_houses += 1
                    elif lv == 6:
                        p.stat_flushes += 1

            if not p.is_bot:
                continue
            p.bot_tilt *= 0.65
            p.bot_confidence *= 0.72
            if not p.in_hand:
                continue
            if p.player_id in winner_ids:
                p.bot_lose_streak = 0
                p.bot_confidence = min(1.0, p.bot_confidence + 0.32)
                p.bot_tilt = max(0.0, p.bot_tilt - 0.35)
            else:
                p.bot_lose_streak += 1
                if p.bet_total >= self.config.big_blind * 10:
                    p.bot_tilt = min(1.0, p.bot_tilt + 0.3)
                    p.bot_confidence = max(-0.5, p.bot_confidence - 0.25)
                if p.bot_lose_streak >= 3:
                    p.bot_tilt = min(1.0, p.bot_tilt + 0.18)

    def _end_hand_cleanup(self) -> None:
        self._update_profiles_and_moods()
        self.status = "showdown"
        self.street = "showdown"
        self.in_runout = False
        self.current_turn_id = None
        self._reset_turn_deadline()
        self.auto_next_paused = False
        self.pause_request_event = None
        for p in self.players.values():
            p.ready = (p.chips >= 1) if p.is_bot else False
        self._refresh_auto_next_hand_deadline(reset=True)

    def emit_bot_chat(self, bot_id: str, text: str) -> None:
        bot = self.players.get(bot_id)
        clean = (text or "").strip()[:60]
        if not bot or not bot.is_bot or not clean:
            return
        bot.bot_chatted_this_hand = True
        self.bot_chat_count_this_hand += 1
        self.last_chat_event = {
            "id": uuid.uuid4().hex[:8],
            "player_id": bot.player_id,
            "player_name": bot.name,
            "text": clean,
            "ts": int(time.time() * 1000),
        }
        self._log(f"{bot.name}：{clean}", "chat")

    def _maybe_bot_quip(self, bot: Player, category: str, prob: float) -> Optional[str]:
        if not bot.is_bot or bot.bot_chatted_this_hand or self.bot_chat_count_this_hand >= 2:
            return None
        if random.random() >= prob:
            return None
        lines = {
            "all_in": ["All-in！发牌看天意！", "拼了，这把推了！", "敢不敢接这一枪？"],
            "big_raise": ["给底池加点温度", "这牌面得保护一下", "意思意思，跟不跟？"],
            "fold_scared": ["太凶了，溜了溜了", "这枪接不住，先撤", "尊重你的重注"],
            "call_hero": ["总觉得你在偷鸡，抓一个！", "赔率合适，看看转牌"],
            "check_trap": ["先过牌看看风向", "让你先表演"],
        }.get(category)
        return random.choice(lines) if lines else None

    def choose_bot_action(self, bot_id: str) -> Tuple[str, dict]:
        bot = self.players.get(bot_id)
        if not bot or not bot.is_active_in_hand or bot.all_in:
            return ("check", {"delay_mult": 0.6})

        bb = max(1, self.config.big_blind)
        sb = max(1, self.config.small_blind)
        to_call = self.to_call(bot)
        can_raise = self.can_player_raise(bot)
        min_to, max_to = self.raise_bounds(bot) if can_raise else (0, 0)
        pot_odds = to_call / max(1, self.pot + to_call) if to_call > 0 else 0.0
        style = bot.bot_style
        active_others = [p for p in self.active_players() if p.player_id != bot_id]
        num_others = max(1, len(active_others))

        def snap_bet(target: int) -> int:
            s = max(1, sb)
            val = int(round(target / s) * s)
            return max(min_to, min(max_to, val))

        def pot_frac_bet(frac: float) -> int:
            return snap_bet(self.current_bet + max(bb, int((self.pot + to_call) * frac)))

        tilt = bot.bot_tilt
        conf = bot.bot_confidence

        # ==================== 翻牌前决策 ====================
        if self.street == "preflop":
            strength = preflop_chen_score(bot.cards)
            style_adj = {"tight": -5.0, "balanced": 0.0, "loose": 7.0, "tricky": 4.0}.get(style, 0.0)
            # 位置与盲注补偿：后位、SB 补齐半盲、BB 防守更积极，避免全桌翻牌前连环弃牌
            is_sb = (bot.seat == self.sb_seat)
            is_bb = (bot.seat == self.bb_seat)
            is_btn = (bot.seat == self.dealer_seat)
            pos_bonus = 3.0 if is_btn else (2.0 if is_sb else (4.0 if is_bb else 0.0))
            eff = strength + style_adj + pos_bonus + tilt * 4.5 + conf * 3.0
            if num_others <= 2:
                eff += 5.0
            elif num_others >= 5:
                eff -= 2.0

            cur_bb_ratio = self.current_bet / bb
            short_stack = bot.chips <= bb * 12

            # 面对无人加注（只有大盲）：Chen 原始分布 P50≈25, P70≈32, P80≈36, P90≈46
            if cur_bb_ratio <= 1.05:
                if to_call == 0:
                    # 大盲面对无人加注：强牌/部分中强牌加注，其余免费过牌看翻牌
                    if eff >= 42 and can_raise:
                        open_to = snap_bet(bb * random.choice([2.5, 3.0, 3.5]))
                        if short_stack and eff >= 56 and random.random() < 0.45:
                            return ("raise", {"target": max_to, "delay_mult": 1.1, "quip": self._maybe_bot_quip(bot, "all_in", 0.25)})
                        return ("raise", {"target": open_to, "delay_mult": 0.95})
                    if eff >= 30 and can_raise and random.random() < (0.42 if style in ("loose", "tricky") else 0.22):
                        return ("raise", {"target": snap_bet(bb * random.choice([2.0, 2.5, 3.0])), "delay_mult": 0.95})
                    return ("check", {"delay_mult": 0.72})

                # 强牌：大概率主动开池加注
                if eff >= 38:
                    if can_raise:
                        open_to = snap_bet(bb * random.choice([2.5, 3.0, 3.5]))
                        if short_stack and eff >= 54 and random.random() < 0.45:
                            return ("raise", {"target": max_to, "delay_mult": 1.1, "quip": self._maybe_bot_quip(bot, "all_in", 0.25)})
                        if random.random() < (0.86 if style != "tricky" else 0.72):
                            return ("raise", {"target": open_to, "delay_mult": 0.95})
                    return ("call", {"delay_mult": 0.85})
                # 中强牌：混合加注与平跟入池
                if eff >= 26:
                    if can_raise and random.random() < (0.50 if style in ("loose", "tricky") else (0.34 if style == "balanced" else 0.24)):
                        return ("raise", {"target": snap_bet(bb * random.choice([2.0, 2.5, 3.0])), "delay_mult": 0.95})
                    return ("call", {"delay_mult": 0.82})
                # 边缘牌 / 投机牌（同花、连张、A/K/Q 高牌等）：较高比例溜底池看翻牌
                if eff >= 18:
                    limp_prob = 0.82 if is_sb else (0.78 if style == "loose" else (0.64 if style == "tricky" else (0.52 if style == "balanced" else 0.30)))
                    if random.random() < limp_prob:
                        if can_raise and style == "tricky" and is_btn and random.random() < 0.18:
                            return ("raise", {"target": snap_bet(bb * 2.5), "delay_mult": 0.95})
                        return ("call", {"delay_mult": 0.82})
                # 小盲半盲赔率极佳，烂牌也偶尔补齐
                if is_sb and pot_odds <= 0.25 and random.random() < (0.48 if style in ("loose", "tricky") else 0.28):
                    return ("call", {"delay_mult": 0.8})
                if style == "loose" and random.random() < 0.24:
                    return ("call", {"delay_mult": 0.8})
                return ("fold", {"delay_mult": 0.65})

            # 面对加注 / 3-bet
            if to_call == 0:
                return ("check", {"delay_mult": 0.72})

            # 超强牌：3-bet / 4-bet 或短码全压
            if eff >= 54:
                if can_raise and (random.random() < 0.72 or cur_bb_ratio < 5):
                    target = max_to if (short_stack or cur_bb_ratio >= 12) else pot_frac_bet(0.85)
                    q = self._maybe_bot_quip(bot, "all_in" if target == max_to else "big_raise", 0.24)
                    return ("raise", {"target": target, "delay_mult": 1.15, "quip": q})
                return ("call", {"delay_mult": 1.0})
            # 强牌：面对普通加注稳健跟注，偶尔 3-bet
            if eff >= 40 and cur_bb_ratio <= (10 if style != "tight" else 6):
                if can_raise and style in ("loose", "tricky") and cur_bb_ratio <= 4.5 and random.random() < 0.24:
                    return ("raise", {"target": pot_frac_bet(0.75), "delay_mult": 1.1})
                return ("call", {"delay_mult": 0.95})
            # 中牌：面对合理加注积极跟注看翻牌（大注提高门槛，让加注有威慑力）
            if eff >= 29 and (cur_bb_ratio <= 3.5 or (cur_bb_ratio <= 6.5 and eff >= 34) or pot_odds <= 0.30):
                call_prob = 0.80 if (is_bb or style in ("loose", "tricky")) else (0.64 if style == "balanced" else 0.40)
                if random.random() < call_prob:
                    return ("call", {"delay_mult": 0.98})
            # 边缘同花/连张面对小加注与大盲好赔率：适当防守
            if eff >= 23 and (to_call <= bb * 2.5 or (is_bb and cur_bb_ratio <= 3.5 and pot_odds <= 0.32)):
                defend_prob = 0.58 if is_bb else (0.48 if style in ("loose", "tricky") else 0.26)
                if random.random() < defend_prob:
                    return ("call", {"delay_mult": 0.98})
            if style == "tricky" and cur_bb_ratio <= 4 and random.random() < 0.12 and can_raise:
                return ("raise", {"target": pot_frac_bet(0.75), "delay_mult": 1.18})
            return ("fold", {"delay_mult": 0.72, "quip": self._maybe_bot_quip(bot, "fold_scared", 0.08)})

        # ==================== 翻牌后决策（蒙特卡洛胜率 + 听牌 + 底池赔率） ====================
        lv, _, _, _ = evaluate_best_hand(bot.cards + self.community_cards)
        draws = detect_draws(bot.cards, self.community_cards)
        iters = 75 if self.config.ai_speed == "slow" else 55
        equity = estimate_equity_mc(bot.cards, self.community_cards, num_others, iterations=iters)
        # 结合听牌潜力与风格微调感知胜率
        draw_bonus = 0.0
        if self.street == "flop":
            draw_bonus = min(0.18, draws["outs"] * 0.015)
        elif self.street == "turn":
            draw_bonus = min(0.10, draws["outs"] * 0.01)

        eff_eq = equity + draw_bonus * 0.35 + tilt * 0.04 + conf * 0.03
        has_monster = (lv >= 5) or (lv == 4 and equity >= 0.78) or (equity >= 0.84)
        bluff_prob = {"tight": 0.08, "balanced": 0.16, "loose": 0.28, "tricky": 0.36}.get(style, 0.16)
        if self.street == "river":
            bluff_prob *= 0.72

        # 无人下注 -> 过牌 或 主动下注
        if to_call == 0:
            if has_monster:
                # 偶尔慢打陷阱
                if self.street in ("flop", "turn") and random.random() < (0.34 if style == "tricky" else 0.20):
                    return ("check", {"delay_mult": 1.0, "quip": self._maybe_bot_quip(bot, "check_trap", 0.12)})
                if can_raise:
                    frac = random.choice([0.5, 0.66, 0.75, 1.0])
                    if self.street == "river" and equity >= 0.90 and random.random() < 0.32:
                        target = max_to
                    else:
                        target = pot_frac_bet(frac)
                    q = self._maybe_bot_quip(bot, "all_in" if target == max_to else "big_raise", 0.22)
                    return ("raise", {"target": target, "delay_mult": 1.15, "quip": q})
                return ("check", {"delay_mult": 0.8})
            if equity >= 0.56 and can_raise and random.random() < 0.58:
                return ("raise", {"target": pot_frac_bet(random.choice([0.33, 0.5, 0.66])), "delay_mult": 1.0})
            if draws["flush_draw"] or draws["oesd"]:
                if can_raise and random.random() < (0.45 if style != "tight" else 0.28):
                    return ("raise", {"target": pot_frac_bet(0.55), "delay_mult": 1.05})
            if can_raise and random.random() < bluff_prob * (0.9 if num_others == 1 else 0.45):
                return ("raise", {"target": pot_frac_bet(random.choice([0.45, 0.65])), "delay_mult": 1.15})
            return ("check", {"delay_mult": 0.85})

        # 面对下注 -> 跟注 / 加注 / 弃牌
        if has_monster:
            if can_raise and random.random() < (0.72 if self.street != "flop" else 0.52):
                target = max_to if (equity >= 0.92 or to_call >= bot.chips * 0.45) else pot_frac_bet(0.85)
                q = self._maybe_bot_quip(bot, "all_in" if target == max_to else "big_raise", 0.24)
                return ("raise", {"target": target, "delay_mult": 1.2, "quip": q})
            return ("call", {"delay_mult": 1.05})

        # 有正期望赔率时跟注，强听牌偶尔半诈唬加注
        call_threshold = pot_odds - (0.04 if style in ("loose", "tricky") else 0.0)
        if eff_eq >= call_threshold + 0.14:
            if can_raise and (draws["flush_draw"] or draws["oesd"]) and random.random() < 0.22:
                return ("raise", {"target": pot_frac_bet(0.75), "delay_mult": 1.2})
            return ("call", {"delay_mult": 1.1, "quip": self._maybe_bot_quip(bot, "call_hero", 0.14 if self.street == "river" else 0.06)})
        if eff_eq >= call_threshold - 0.02:
            if pot_odds <= 0.36 or to_call <= bb * 2:
                return ("call", {"delay_mult": 1.15})
            if random.random() < 0.48:
                return ("call", {"delay_mult": 1.25})
        if draws["flush_draw"] and pot_odds <= 0.38:
            return ("call", {"delay_mult": 1.1})
        if style == "tricky" and self.street != "river" and can_raise and random.random() < 0.10:
            return ("raise", {"target": pot_frac_bet(0.75), "delay_mult": 1.25})
        return ("fold", {"delay_mult": 0.95 if to_call >= self.pot * 0.5 else 0.72, "quip": self._maybe_bot_quip(bot, "fold_scared", 0.16 if to_call >= self.pot * 0.5 else 0.05)})

    def serialize_for(self, viewer_id: str) -> dict:
        viewer = self.players.get(viewer_id)
        is_showdown = self.status == "showdown"
        show_all_active = (
            self.runout_reveal
            or (is_showdown and bool(self.last_result and self.last_result.get("show_all_cards")))
        )

        winning_best_ids = set((self.last_result or {}).get("winning_best_card_ids") or []) if is_showdown else set()

        players_payload = []
        for p in self.ordered_players():
            reveal = False
            if p.in_hand and p.cards:
                if p.player_id == viewer_id:
                    reveal = True
                elif p.revealed_cards:
                    reveal = True
                elif show_all_active and not p.folded:
                    reveal = True

            cards_data = None
            hand_name = None
            hand_level = 0
            best_card_ids: List[str] = []
            if p.in_hand and p.cards:
                if reveal:
                    cards_data = [c.to_dict() for c in p.cards]
                    if self.community_cards:
                        hand_level, _, hand_name, best_five = evaluate_best_hand(p.cards + self.community_cards)
                        best_card_ids = [c.id for c in best_five]
                    else:
                        hand_name = preflop_hand_label(p.cards)
                else:
                    cards_data = [None, None]

            players_payload.append({
                "player_id": p.player_id,
                "name": p.name,
                "seat": p.seat,
                "position_tag": p.position_tag if self.status != "waiting" else "",
                "chips": p.chips,
                "is_bot": p.is_bot,
                "is_host": p.player_id == self.host_id,
                "is_dealer": p.seat == self.dealer_seat and self.status != "waiting",
                "is_sb": p.seat == self.sb_seat and self.status != "waiting",
                "is_bb": p.seat == self.bb_seat and self.status != "waiting",
                "is_turn": p.player_id == self.current_turn_id and self.status == "playing" and not self.in_runout,
                "connected": p.connected,
                "ready": p.ready,
                "auto_play": p.auto_play,
                "is_busted": p.chips < 1,
                "total_in": p.total_in,
                "borrowed_total": p.borrowed_total,
                "lent_total": p.lent_total,
                "net_profit": p.net_profit,
                "in_hand": p.in_hand,
                "folded": p.folded,
                "all_in": p.all_in,
                "street_bet": p.street_bet,
                "bet_total": p.bet_total,
                "last_action": p.last_action,
                "round_action": p.round_action,
                "action_history": p.action_history,
                "cards": cards_data,
                "hand_name": hand_name,
                "hand_level": hand_level,
                "best_card_ids": best_card_ids,
                "revealed_cards": p.revealed_cards,
            })

        my_actions = {
            "can_fold": False,
            "can_check": False,
            "can_call": False,
            "call_cost": 0,
            "is_all_in_call": False,
            "can_raise": False,
            "is_open_bet": False,
            "min_raise_to": 0,
            "max_raise_to": 0,
            "raise_presets": [],
            "can_show_cards": False,
            "can_start": False,
            "start_block_reason": "",
            "can_ready": False,
            "is_ready": False,
            "is_busted": False,
            "can_grant": False,
            "can_borrow": False,
            "loan_lenders": [],
            "can_pause_auto_next": False,
            "can_request_pause": False,
        }

        if viewer:
            my_actions["is_busted"] = viewer.chips < 1
            if self.status == "playing" and not self.in_runout and viewer.is_active_in_hand and self.current_turn_id == viewer.player_id:
                need = self.to_call(viewer)
                my_actions["can_fold"] = True
                if need == 0:
                    my_actions["can_check"] = True
                else:
                    my_actions["can_call"] = True
                    my_actions["call_cost"] = min(need, viewer.chips)
                    my_actions["is_all_in_call"] = viewer.chips <= need
                if self.can_player_raise(viewer):
                    min_to, max_to = self.raise_bounds(viewer)
                    my_actions["can_raise"] = True
                    my_actions["is_open_bet"] = (self.current_bet == 0)
                    my_actions["min_raise_to"] = min_to
                    my_actions["max_raise_to"] = max_to
                    my_actions["raise_presets"] = self.raise_presets(viewer)
            elif self.status != "playing":
                ok_start, start_err = self.can_start()
                my_actions["can_start"] = (viewer.player_id == self.host_id) and ok_start
                my_actions["start_block_reason"] = "" if ok_start else (start_err or "")
                my_actions["can_ready"] = (self.hand_number == 0) and (viewer.player_id != self.host_id) and (viewer.chips >= 1)
                my_actions["is_ready"] = bool(viewer.ready)
                my_actions["can_grant"] = (viewer.player_id == self.host_id)
                lenders = [
                    {"player_id": p.player_id, "name": p.name, "chips": p.chips}
                    for p in self.ordered_players()
                    if not p.is_bot and p.player_id != viewer.player_id and p.chips >= max(10, self.config.big_blind)
                ]
                my_actions["loan_lenders"] = lenders
                my_actions["can_borrow"] = len(lenders) > 0
                has_auto_timer = (self.status == "showdown" and self.hand_number > 0 and self.auto_next_hand_deadline is not None)
                my_actions["can_pause_auto_next"] = (viewer.player_id == self.host_id) and has_auto_timer
                my_actions["can_request_pause"] = (viewer.player_id != self.host_id) and (not viewer.is_bot) and has_auto_timer
                if (
                    self.status == "showdown"
                    and self.last_result
                    and self.last_result.get("won_by_fold")
                    and self.last_result.get("fold_winner_id") == viewer.player_id
                    and not viewer.revealed_cards
                ):
                    my_actions["can_show_cards"] = True

        turn_remaining_ms: Optional[int] = None
        if (
            self.status == "playing"
            and not self.in_runout
            and self.current_turn_id
            and self.config.turn_timeout > 0
            and self.turn_deadline is not None
        ):
            turn_remaining_ms = max(0, int((self.turn_deadline - time.time()) * 1000))

        auto_next_remaining_ms: Optional[int] = None
        if self.status == "showdown" and self.hand_number > 0 and self.auto_next_hand_deadline is not None:
            auto_next_remaining_ms = max(0, int((self.auto_next_hand_deadline - time.time()) * 1000))

        # 计算当前边池预览（仅在有人 all-in 且形成多个池时显示）
        live_side_pots: List[dict] = []
        if self.status == "playing" and any(p.all_in for p in self.active_players()):
            pots_preview, _ = self._compute_side_pots()
            if len(pots_preview) > 1:
                live_side_pots = [{"label": pt["label"], "amount": pt["amount"]} for pt in pots_preview]

        return {
            "room_code": self.code,
            "host_id": self.host_id,
            "status": self.status,
            "street": self.street,
            "street_name": STREET_NAMES.get(self.street, self.street),
            "in_runout": self.in_runout,
            "config": self.config.to_dict(),
            "pot": self.pot,
            "current_bet": self.current_bet,
            "last_full_raise": self.last_full_raise,
            "side_pots": live_side_pots,
            "community_cards": [c.to_dict() for c in self.community_cards],
            "winning_best_card_ids": sorted(winning_best_ids),
            "hand_number": self.hand_number,
            "current_turn_id": self.current_turn_id,
            "turn_timeout": self.config.turn_timeout,
            "turn_remaining_ms": turn_remaining_ms,
            "auto_next_remaining_ms": auto_next_remaining_ms,
            "auto_next_paused": self.auto_next_paused,
            "pause_request_event": self.pause_request_event,
            "turn_seq": self.turn_seq,
            "players": players_payload,
            "me": viewer_id,
            "my_actions": my_actions,
            "pending_loans_for_me": [ln for ln in self.pending_loans.values() if ln["lender_id"] == viewer_id],
            "my_pending_loans": [ln for ln in self.pending_loans.values() if ln["borrower_id"] == viewer_id],
            "ledger": self.build_ledger(),
            "last_result": self.last_result,
            "last_action_event": self.last_action_event,
            "last_street_event": self.last_street_event,
            "last_chat_event": self.last_chat_event,
            "logs": self.logs[-24:],
        }


class RoomManager:
    def __init__(self) -> None:
        self.rooms: Dict[str, GameRoom] = {}

    def _generate_code(self) -> str:
        for _ in range(100):
            code = "".join(random.choices(ROOM_CODE_ALPHABET, k=6))
            if code not in self.rooms:
                return code
        return uuid.uuid4().hex[:6].upper()

    def create_room(
        self,
        host_name: str,
        config_data: Optional[dict] = None,
        player_id: Optional[str] = None,
    ) -> Tuple[GameRoom, Player]:
        cfg = RoomConfig()
        if config_data:
            cfg.small_blind = max(1, min(500, int(config_data.get("small_blind", 10))))
            bb = int(config_data.get("big_blind", cfg.small_blind * 2))
            cfg.big_blind = max(cfg.small_blind, min(1000, bb))
            cfg.ante = max(0, min(cfg.big_blind, int(config_data.get("ante", 0))))
            cfg.starting_chips = max(cfg.big_blind * 10, min(100000, int(config_data.get("starting_chips", 2000))))
            cfg.max_players = max(2, min(8, int(config_data.get("max_players", 6))))
            ai_spd = str(config_data.get("ai_speed", "normal"))
            if ai_spd in VALID_AI_SPEEDS:
                cfg.ai_speed = ai_spd
            if "turn_timeout" in config_data:
                try:
                    tt = int(config_data.get("turn_timeout", 30))
                    if tt in VALID_TURN_TIMEOUTS:
                        cfg.turn_timeout = tt
                except (TypeError, ValueError):
                    pass
            if "auto_next_seconds" in config_data:
                try:
                    ans = int(config_data.get("auto_next_seconds", 30))
                    if ans in VALID_AUTO_NEXT_SECONDS:
                        cfg.auto_next_seconds = ans
                except (TypeError, ValueError):
                    pass

        code = self._generate_code()
        pid = player_id or uuid.uuid4().hex[:12]
        room = GameRoom(code=code, host_id=pid, config=cfg)
        player, _ = room.add_player(name=host_name, player_id=pid)
        assert player is not None
        self.rooms[code] = room
        return room, player

    def get_room(self, code: str) -> Optional[GameRoom]:
        if not code:
            return None
        return self.rooms.get(code.strip().upper())

    def cleanup_empty_rooms(self) -> None:
        empty_codes = [
            code for code, room in self.rooms.items()
            if not any(not p.is_bot for p in room.players.values())
        ]
        for code in empty_codes:
            del self.rooms[code]
