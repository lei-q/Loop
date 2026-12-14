#!/bin/bash
# M1 正式对照：errand 基线九条只读任务。
# 用法：run-errand.sh <轮次标签> <输出目录>
# 与 shadow 侧共用同一冻结任务集、同一设备、同一复位脚本；每条单独一个日志。
set -u

ROUND="${1:?轮次标签}"
OUT="${2:?输出目录}"
SERIAL="${SERIAL:-172.25.58.1:5555}"
LOOPD=/Users/lay/VscodeProject/echo-hand/target/debug/loopd
cd /Users/lay/VscodeProject/echo-hand || exit 1
mkdir -p "$OUT"

# id|app|steps
TASKS=(
  "dy.search_stop|com.ss.android.ugc.aweme|"
  "dy.list_results|com.ss.android.ugc.aweme|"
  "dy.profile|com.ss.android.ugc.aweme|"
  "dy.comments|com.ss.android.ugc.aweme|40"
  "dy.browse_nolike|com.ss.android.ugc.aweme|50"
  "xhs.search_stop|com.xingin.xhs|"
  "xhs.list_notes|com.xingin.xhs|"
  "xhs.my_stats|com.xingin.xhs|"
  "xhs.read_comments|com.xingin.xhs|40"
)

goal_of() {
  case "$1" in
    dy.search_stop) echo "打开抖音，在搜索框输入「狗狗」并搜索，最后让手机停在「狗狗」的搜索结果页，不要点开任何视频" ;;
    dy.list_results) echo "打开抖音搜「猫咪」，把靠前 5 个视频的标题、作者、点赞数整理给我" ;;
    dy.profile) echo "在抖音搜「人民日报」，打开第一个账号的主页，告诉我它的粉丝数" ;;
    dy.comments) echo "打开抖音推荐里的第一个视频，把前 3 条评论读给我" ;;
    dy.browse_nolike) echo "在抖音刷两分钟推荐视频，正常上下滑，不要点赞、不要关注、不要评论，最后告诉我看到的内容大概是哪几类" ;;
    xhs.search_stop) echo "打开小红书，搜「咖啡」，停在搜索结果页，不要点开任何笔记" ;;
    xhs.list_notes) echo "在小红书搜「露营」，把靠前 5 篇笔记的标题、作者、点赞数整理给我" ;;
    xhs.my_stats) echo "打开小红书「我」的页面，告诉我关注、粉丝、获赞与收藏各是多少" ;;
    xhs.read_comments) echo "打开小红书「我」页面里的第一篇笔记，把它的评论读给我；没有评论就明说没有" ;;
  esac
}

reset_phone() {
  adb -s "$SERIAL" shell input keyevent HOME >/dev/null 2>&1
  adb -s "$SERIAL" shell "am force-stop com.ss.android.ugc.aweme; am force-stop com.xingin.xhs; am force-stop com.android.chrome" >/dev/null 2>&1
  sleep 2
}

echo "=== errand $ROUND 开始（$(date '+%F %T')），设备 $SERIAL"
for row in "${TASKS[@]}"; do
  IFS='|' read -r id app steps <<<"$row"
  goal=$(goal_of "$id")
  log="$OUT/$id.log"
  echo "--- $id  $(date '+%T')"
  reset_phone
  start=$(date +%s)
  if [ -n "$steps" ]; then
    perl -e 'alarm shift; exec @ARGV' 420 "$LOOPD" errand "$SERIAL" "$goal" --app "$app" --agent "bun agent/src/main.ts" --steps "$steps" --db "$OUT/eval.db" </dev/null >"$log" 2>&1
  else
    perl -e 'alarm shift; exec @ARGV' 420 "$LOOPD" errand "$SERIAL" "$goal" --app "$app" --agent "bun agent/src/main.ts" --db "$OUT/eval.db" </dev/null >"$log" 2>&1
  fi
  code=$?
  end=$(date +%s)
  status=$(grep -oE "\[(done|failed|asked|stopped|running)\]" "$log" | tail -1 | tr -d '[]')
  echo "    -> ${status:-?}  退出码 $code  $((end-start))s"
done
echo "=== errand $ROUND 结束（$(date '+%F %T')）"
