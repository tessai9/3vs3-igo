// CPU対戦で、境界がほぼ決まったら KataGo の判定(死に石込み)で数えて終局できるようにする。
// 判定の基準と数え方は教育モードと同じ(coach.ts の isSettled / ownershipCells)。
import { BLACK, type Cell, type Game } from "../shared/game.js";
import { isSettled, ownershipCells } from "../shared/coach.js";
import type { RoomView } from "../shared/protocol.js";
import type { Room } from "../shared/room.js";

/** 手番側から見た所有の見込みを返す評価関数 */
type Evaluate = (game: Game) => Promise<{ ownership: Float32Array }>;

export class FinishOffer {
  /** 境界がほぼ決まっている(相手の番の間も、次に自分の番で読み直すまで保つ) */
  canFinish = false;
  onUpdate: () => void = () => {};
  /** その対局で初めて境界が決まったとき */
  onOffer: () => void = () => {};

  private offered = false;
  /** 判定した(判定中の)手数。同じ局面を何度も読まないため */
  private checkedAt = -1;
  private gameNo = 0;
  /** 今の局面を数えた結果。押したときに読み直さず、判定したものをそのまま使う */
  private counted: { moveCount: number; cells: Cell[] } | null = null;

  constructor(
    private room: Room,
    private evaluate: Evaluate,
  ) {}

  /** 今の局面の判定が済んでいて、押せば終局できる */
  get ready(): boolean {
    return this.canFinish && this.counted?.moveCount === this.room.gameClone().moves.length;
  }

  /** 状態が届くたびに呼ぶ。自分の番なら境界が決まったかを読む */
  update(r: RoomView) {
    if (r.status !== "playing") {
      this.gameNo++;
      this.canFinish = this.offered = false;
      this.checkedAt = -1;
      this.counted = null;
      return;
    }
    if (r.you.seat === null || r.turnSeat !== r.you.seat || this.checkedAt === r.moveCount) return;
    this.checkedAt = r.moveCount;
    void this.check();
  }

  private async check() {
    const gameNo = this.gameNo;
    const game = this.room.gameClone();
    // ネットが使えないときは判定なし(これまでどおり連続パスで終局する)
    const own = await this.evaluate(game).then(
      (e) => e.ownership,
      (e) => (console.warn("終局の判定に失敗しました", e), null),
    );
    if (gameNo !== this.gameNo || this.room.gameClone().moves.length !== game.moves.length) return;
    this.canFinish = !!own && isSettled(game, own);
    this.counted = own && this.canFinish ? { moveCount: game.moves.length, cells: ownershipCells(game.toPlay === BLACK ? own : own.map((v) => -v)) } : null;
    this.onUpdate();
    if (this.canFinish && !this.offered) {
      this.offered = true;
      this.onOffer();
    }
  }

  /** 数えて終局する。自分の番だけ */
  finish() {
    if (!this.ready) return;
    this.room.finishByOwnership(this.counted!.cells, "KataGo の判定で数えました");
  }
}
