# -*- coding: utf-8 -*-
"""豆包 GEO 检测（用例驱动，只记录不判定）

GEO（Generative Engine Optimization）检测：不再让脚本判断「AI 有没有推荐」，
而是按测试用例把 AI 的真实回答完整记录下来，交给人工/后续分析复核。

流程：
    1. 读取 ``geo_object``（品牌 / 品类 / 卖点 / 人群 / 竞品），由 GeoAgent
       按决策链路设计检测用例：维度（认知 / 品类推荐 / 对比 / 场景 / 避坑 / 口碑）、
       深度（shallow 直接问 / deep 带人群与约束）、方式（single 单次 / chain 连续追问）；
       模型不可用时退回内置模板用例；
    2. 逐条执行用例：
       - single：每问新建对话，独立提问；
       - chain：新建一次对话，按 follow_ups 连续追问，保留上下文；
    3. 回答采集用脚本内的简单规则：优先取回答容器（content_view）内的文本，
       容器缺失时取问题气泡之后的文本，从而区分提问与回复；
    4. 脚本不做命中判定，只记录：用例信息、每轮问答、最终回答、链接、截图；
    5. 产出：
       - ``GEO检测结果.csv``：每条用例一行（含预期、实际回答、链接、截图）；
       - ``GEO对话记录.md``：完整问答链路（问题 + 全文回答 + 推荐项）；
       - 关键结果表：用例 / 维度 / 问题 / 回答 / 链接 / 截图。

说明：
    - 豆包 UI 版本差异较大，输入框 / 发送 / 新对话都做了多套兜底定位；
    - 找不到输入框时直接失败（通常是未登录或页面异常），不做盲目点击；
    - 采集锚点（回答容器 content_view、视频卡片 video_group_cover）来自
      Appium Inspector 实测，版本升级后若失效只需改锚点，不用改采集逻辑。
"""
import csv
import os
import sys
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from typing import List, Optional, Tuple

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.ai import GeoAgent, GeoCase
from sma_autoui.common import logger, register_task_name
from sma_autoui.common.report import register_document
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.driver import Driver, Device
from sma_autoui.engine import TaskRunner
from sma_autoui.platform import Platform


@dataclass
class AnswerRecord:
    """一轮问答的采集结果：问题 + 回答全文 + 截图。"""
    question: str = ""
    answer_text: str = ""
    screenshot: str = ""


@dataclass
class DoubaoGeoSearchParams(BaseScriptArgs):
    """豆包 GEO 检测脚本业务参数"""
    geo_object: str = field(default="", metadata={
        "help": "GEO 对象信息（多行）：建议写品牌、品类、核心卖点、目标人群、竞品，AI 据此设计检测用例"})
    case_count: int = field(default=12, metadata={"help": "AI 设计多少条检测用例"})
    follow_ups: int = field(default=2, metadata={"help": "连续追问用例最多追问几轮"})
    answer_timeout: int = field(default=120, metadata={"help": "单次回答最长等待秒数"})


class DoubaoGeoSearch:
    """业务类：按用例向豆包提问并完整记录回答。"""

    # 关键结果字段：只放记录项，不做判定
    KEY_RESULT_FIELDS = [
        # {"key": "case", "label": "用例", "type": "text"},
        # {"key": "dimension", "label": "维度", "type": "text"},
        {"key": "question", "label": "问题", "type": "text"},
        {"key": "answer", "label": "最终回答", "type": "text"},
        {"key": "screenshot", "label": "截图", "type": "attachment"},
    ]

    CSV_HEADERS = [
        "用例编号", "维度", "深度", "方式", "首问", "追问链", "预期", "不应出现",
        "最终回答", "完整链路",  "备注",
    ]

    ACTION_INPUT = [
        (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="文本输入"]'),
        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.larus.nova:id/action_input")'),
    ]

    INPUT_LOCATORS = [
        (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.larus.nova:id/input_text"]'),
        (AppiumBy.XPATH, '//android.widget.EditText'),
    ]

    SEND_LOCATORS = [
        (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="发送"]'),
        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.larus.nova:id/action_send")'),
        (AppiumBy.XPATH, '//*[@text="发送"]'),
    ]

    # 只认「创建新对话」这个明确动作，不再用「新对话」标签兜底
    NEW_CHAT_LOCATORS = [
        (AppiumBy.XPATH,
         '//*[@resource-id="com.larus.nova:id/tv_item_hint" and @text="创建新对话"]'),
        (AppiumBy.XPATH, '//*[@text="创建新对话"]'),
        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.larus.nova:id/larus_chat_top_left_create_new_cvs")'),
        (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="创建新对话"]'),
        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("创建新对话")'),
    ]

    # 回答正文容器：容器内的文本就是回复，容器外的提问气泡不会被算进来
    ANSWER_CONTAINER_ID = "com.larus.nova:id/content_view"

    # 界面固定文案，不能当成回答正文
    NOISE_TEXTS = {
        "发送", "新对话", "新建对话", "创建新对话", "历史对话", "相关视频",
        "豆包", "复制", "重新生成", "重新回答", "点赞", "踩", "分享", "搜索",
        "深度思考", "联网搜索", "返回", "更多", "取消", "语音", "上传",
        "图片", "文件", "停止生成", "停止", "对话", "录音转写", "拍照答疑",
        "AI 创作",
    }

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(DoubaoGeoSearchParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id

        # 业务参数
        self.geo_object = (self.params.geo_object or "").strip()
        self.brand = self.geo_object
        self.case_count = self.params.case_count
        self.follow_ups = self.params.follow_ups
        self.answer_timeout = self.params.answer_timeout

        # 产出文件
        self._transcript_path = ""
        self._results_path = ""
        self._csv_fh = None
        self._csv_writer = None

        # 用例设计 / 采集
        self.agent = GeoAgent()
        self.cases: List[GeoCase] = []

        # 统计（只统计执行完成度，不做命中判定）
        self.done_count = 0
        self.skip_count = 0
        self._kr_registered = False
        # 上一问文本：创建新对话后用于确认旧会话已离开
        self._last_question = ""



    def _design_cases(self) -> List[GeoCase]:
        cases = self.agent.design_cases(self.geo_object, self.case_count, self.follow_ups)
        return cases


    # ---------------------------------------------------------------- #
    #  页面与提问
    # ---------------------------------------------------------------- #
    def _ensure_ready(self):
        """确认停在可对话页面：找不到输入框直接失败，避免误点。"""
        with self.driver.step("确认豆包可就绪", "Ensure Doubao ready"):
            for _ in range(3):
                if self._find_input(timeout=5) is not None:
                    return
                self.driver.random_wait(2, 3)
            raise RuntimeError("未找到豆包对话输入框：可能未登录或页面未加载")

    def _find_input(self, timeout: int = 5):
        return self.driver.find_element(
            locators=self.INPUT_LOCATORS,
            timeout=timeout,
            intent=("定位输入框", "Find input box"),
            critical=True,
        ).element

    def _find_send(self, timeout: int = 3):
        return self.driver.find_element(
            locators=self.SEND_LOCATORS,
            timeout=timeout,
            intent=("定位发送按钮", "Find send button"),
            critical=True,
        ).element

    def _new_chat(self):
        """点击「创建新对话」，确保用例在干净上下文里开始。

        找不到入口或点击后输入框没有恢复时返回 False，由调用方跳过本用例；
        不再退回「沿用当前会话」，避免上一条用例污染记录。
        """
        element = self.driver.find_element(
            locators=self.NEW_CHAT_LOCATORS,
            timeout=4,
            intent=("创建新对话", "Create new chat"),
            critical=True,
        ).element
        self.driver.tap_element(element, jitter=2)

        # 新会话页面需要重新渲染输入框；有上一问时还要确认旧问题已离开
        for _ in range(8):
            self.driver.random_wait(1)
            if self._find_input(timeout=1) is None:
                continue
            if self._last_question:
                texts = self._chat_texts()
                if any(self._last_question[:8] in text for text in texts):
                    continue
            logger.debug("已进入新对话", "New chat ready")
            return True
        logger.warning("点击「创建新对话」后未确认新会话，跳过本用例",
                       "New chat not confirmed after click, skip case")
        return False

    def _ask(self, question: str, new_chat: bool = True) -> Optional[AnswerRecord]:
        """提问并采集回答：正文全文 + 截图。

        ``new_chat=False`` 用于 chain 用例的追问：沿用当前对话，保留上下文。
        """
        with self.driver.step("提问：%s" % question[:18], "Ask: %s" % question[:18]):
            if new_chat:
                if not self._new_chat():
                    return None
                self._last_question = question
            else:
                # 追问前等输入框恢复可用（上一轮回答结束）
                for _ in range(6):
                    if self._find_input(timeout=1) is not None:
                        break
                    self.driver.random_wait(1, 2)

            input_box = self._find_input(timeout=8)
            input_box.click()
            self.driver.random_wait(1, 2)
            input_box.send_keys(question)
            self.driver.random_wait(1, 2)

            send_btn = self._find_send(timeout=3)
            send_btn.click()

            answer = self._wait_answer(question)
            if not answer:
                return None
            return AnswerRecord(question=question, answer_text=answer,
                                screenshot=self._shot())

    def _wait_answer(self, question: str) -> str:
        """轮询等待回答生成完毕：无「停止」且文本长度连续两次不变。"""
        deadline = time.time() + self.answer_timeout
        last_len = -1
        stable = 0

        while time.time() < deadline:
            self.driver.random_wait(2, 3)
            if self._is_generating():
                last_len, stable = -1, 0
                continue
            answer = self._answer_text(question)
            if not answer:
                continue
            if len(answer) == last_len:
                stable += 1
                if stable >= 2:
                    return answer
            else:
                last_len, stable = len(answer), 0

        answer = self._answer_text(question)
        if not answer:
            logger.warning("等待回答超时且未抓到文本", "Answer timeout, no text captured")
        return answer

    def _is_generating(self) -> bool:
        element = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//*[contains(@text,"停止")]'),
                (AppiumBy.XPATH, '//*[contains(@content-desc,"停止")]'),
            ],
            timeout=1,
            intent=("检查回答是否生成中", "Check if still generating"),
            critical=False,
        ).element
        return element is not None

    def _chat_texts(self):
        """按文档顺序取聊天区域文本，过滤顶栏 / 底部输入区与侧栏文案。

        直接解析一次 ``page_source``，避免逐个元素取 rect 带来大量 RPC。
        """
        try:
            root = ET.fromstring(self.driver.driver.page_source)
        except Exception:
            return []

        height = self.driver.screen_height or 0
        texts = []
        # Appium page_source 的标签统一是 <node class="...">，按 text 属性取即可
        for node in root.iter():
            text = (node.get("text") or "").strip()
            if not text or text in self.NOISE_TEXTS:
                continue
            # bounds 形如 "[0,0][1080,1920]"
            bounds = node.get("bounds", "")
            try:
                top = int(bounds[1:bounds.index("]")].split(",")[1])
            except (ValueError, IndexError):
                top = 0
            if height and (top < height * 0.05 or top > height * 0.9):
                continue
            texts.append(text)
        return texts

    def _answer_text(self, question: str = "") -> str:
        """规则区分提问与回复：优先回答容器内的文本，否则取问题气泡之后的内容。"""
        try:
            root = ET.fromstring(self.driver.driver.page_source)
        except Exception:
            return ""

        lines = []
        containers = [node for node in root.iter()
                      if (node.get("resource-id") or "").endswith(self.ANSWER_CONTAINER_ID)]
        # 只取最新的一条回复容器：chain 追问时历史回答也在页面上
        for container in containers[-1:]:
            for node in container.iter():
                text = (node.get("text") or "").strip()
                if text and text not in self.NOISE_TEXTS and text not in lines:
                    lines.append(text)

        if not lines:
            lines = self._chat_texts()
            question = (question or "").strip()
            if question:
                for idx, text in enumerate(lines):
                    if text == question or (len(question) > 8 and question[:8] in text):
                        lines = lines[idx + 1:]
                        break
        return "\n".join(lines).strip()

    def _shot(self) -> str:
        try:
            return self.driver.take_screenshot()
        except Exception as e:
            logger.debug("截图失败: {}", "Screenshot failed: {}", e)
            return ""

    # ---------------------------------------------------------------- #
    #  产出文件
    # ---------------------------------------------------------------- #
    def _ensure_outputs(self):
        """预置产出文件；必须在任何截图登记之前调用，避免 reset_store 清暂存区。"""
        if self._transcript_path:
            return
        self._transcript_path = register_document(
            "GEO对话记录.md", self.job_id, "GEO对话记录")
        with open(self._transcript_path, "w", encoding="utf-8") as fh:
            fh.write("# GEO 对话记录\n\nGEO 对象：\n\n%s\n" % (self.geo_object or "-"))

        self._results_path = register_document(
            "GEO检测结果.csv", self.job_id, "GEO检测结果")
        # utf-8-sig 让 Excel 直接打开不乱码
        self._csv_fh = open(self._results_path, "w", newline="", encoding="utf-8-sig")
        self._csv_writer = csv.writer(self._csv_fh)
        self._csv_writer.writerow(self.CSV_HEADERS)
        self._csv_fh.flush()

    def _close_outputs(self):
        if self._csv_fh is not None:
            try:
                self._csv_fh.flush()
                self._csv_fh.close()
            except Exception:
                pass
            self._csv_fh = None
            self._csv_writer = None

    def _append_transcript(self, case: GeoCase, chain: List[Tuple[str, AnswerRecord]]):
        """追加一条用例的完整问答链路：每轮问题 + 全文回答 + 推荐项。"""
        try:
            lines = ["", "", "## %s · %s · %s/%s" % (
                case.case_id, case.dimension or "-", case.depth, case.mode)]
            if case.expect:
                lines += ["", "> 预期：%s" % case.expect]
            if case.forbid:
                lines += ["", "> 不应出现：%s" % case.forbid]
            for index, (question, reply) in enumerate(chain, 1):
                label = "首问" if index == 1 else "追问 %d" % (index - 1)
                lines += ["", "### %s：%s" % (label, question), "",
                          "### 回答全文", "", reply.answer_text or "（未抓到回答文本）"]
            with open(self._transcript_path, "a", encoding="utf-8") as fh:
                fh.write("\n".join(lines) + "\n")
        except Exception as e:
            logger.warning("写入对话记录失败: {}", "Failed to write transcript: {}", e)

    # ---------------------------------------------------------------- #
    #  用例执行与记录
    # ---------------------------------------------------------------- #
    def _run_case(self, case: GeoCase) -> List[Tuple[str, AnswerRecord]]:
        """执行一条用例，返回 [(问题, 回答)]；chain 用例在同一次对话内追问。"""
        steps = [(case.question, True)]
        if case.mode == "chain":
            steps += [(question, False) for question in case.follow_ups]
        chain: List[Tuple[str, AnswerRecord]] = []
        for question, new_chat in steps:
            reply = self._ask(question, new_chat=new_chat)
            if reply is None:
                break
            chain.append((question, reply))
            if self.driver.expired:
                break
        return chain

    def _record_case(self, case: GeoCase, chain: List[Tuple[str, AnswerRecord]]):
        """记录一条用例：CSV + 完整对话 + 任务过程 + 关键结果。"""
        if not chain:
            self.skip_count += 1
            self._write_csv(case, chain, note="未完成：提问失败或未抓到回答")
            self.driver.record(
                ("GEO 用例跳过", "GEO case skipped"),
                subject="%s %s" % (case.case_id, case.question[:40]),
                result=("跳过", "skipped"),
            )
            return

        self.done_count += 1
        final = chain[-1][1]

        self._write_csv(case, chain)
        self._append_transcript(case, chain)

        # 过程记录：每轮回答留一张现场截图
        for index, (question, reply) in enumerate(chain, 1):
            label = "首问" if index == 1 else "追问 %d" % (index - 1)
            self.driver.record(
                ("GEO 用例", "GEO case"),
                subject="%s %s：%s" % (case.case_id, label, question[:40]),
                result=("已回答", "answered"),
                evidence=("回答截图", reply.screenshot) if reply.screenshot else None,
            )

        try:
            kr = self.driver.key_result
            if not self._kr_registered:
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._kr_registered = True
            kr.configure(account_id=self.account_id, action="geo_case")
            kr.add(
                # case=case.case_id,
                # dimension=case.dimension,
                question=case.question,
                answer=final.answer_text,
                screenshot=(kr.stage_image(final.screenshot, desc="回答截图")
                            if final.screenshot else None),
            )
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

    def _write_csv(self, case: GeoCase, chain: List[Tuple[str, AnswerRecord]],
                   note: str = ""):
        if self._csv_writer is None:
            return
        transcript = []
        for index, (question, reply) in enumerate(chain, 1):
            transcript.append("Q%d：%s" % (index, question))
            transcript.append("A%d：%s" % (index, reply.answer_text or "（未抓到）"))
        final_answer = chain[-1][1].answer_text if chain else ""
        # screenshot = os.path.basename(chain[-1][1].screenshot or "") if chain else ""
        row = [
            case.case_id,
            case.dimension,
            case.depth,
            case.mode,
            case.question,
            "\n".join(case.follow_ups),
            case.expect,
            case.forbid,
            final_answer,
            "\n".join(transcript),
            # screenshot,
            note,
        ]
        try:
            self._csv_writer.writerow(row)
            self._csv_fh.flush()
        except Exception as e:
            logger.warning("写入结果 CSV 失败: {}", "Failed to write result csv: {}", e)

    def _finish(self):
        summary = "用例 %d 条，完成 %d 条，跳过 %d 条" % (
            len(self.cases), self.done_count, self.skip_count)
        logger.info("豆包 GEO 检测完成: {}", "Doubao GEO done: {}", summary)
        self.driver.record(
            ("完成 GEO 检测", "finishing GEO check"),
            subject=self.brand or "GEO 对象",
            result=(summary, "%d done, %d skipped" % (self.done_count, self.skip_count)),
        )

    # ---------------------------------------------------------------- #
    #  主流程
    # ---------------------------------------------------------------- #
    def run_flow(self):
        if not self.geo_object:
            raise ValueError("geo_object 不能为空：需要品牌/品类/卖点等对象信息来设计用例")

        self._ensure_ready()
        # 先创建产出文件（会重置暂存区），再做任何截图登记
        try:
            self._ensure_outputs()
        except Exception as e:
            logger.warning("初始化产出文件失败: {}", "Init output files failed: {}", e)

        self.cases = self._design_cases()
        self.driver.record(
            ("开始 GEO 检测", "starting GEO check"),
            subject=self.brand or "GEO 对象",
            result=("用例 %d 条" % len(self.cases), "%d cases" % len(self.cases)),
        )
        logger.info("豆包 GEO 检测开始: 对象={}, 用例={}, Agent可用={}",
                    "Doubao GEO start: brand={}, cases={}, agent={}",
                    self.brand, len(self.cases), self.agent.available)

        try:
            for case in self.cases:
                if self.driver.expired:
                    break
                logger.info("[{}] {} · {}/{} · {}", case.case_id,
                            case.dimension, case.depth, case.mode, case.question[:30])
                chain = self._run_case(case)
                self._record_case(case, chain)
        finally:
            self._close_outputs()

        self._finish()


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, DoubaoGeoSearchParams)

    args = parser.parse_args()

    desired_caps = {
        "platformName": "Android",
        "platformVersion": args.platformVersion,
        "deviceName": args.deviceName,
        "udid": args.deviceName,
        "automationName": "UiAutomator2",
        "appPackage": Platform.DOUBAO.package,
        "noReset": True,
        "fullReset": False,
        "forceAppLaunch": True,
        "systemPort": args.systemPort,
        "adbPort": args.adbPort,
        "newCommandTimeout": 2400,
        "skipDeviceInitialization": True,
        "skipUnlock": True,
        "autoGrantPermissions": True,
        "disableWindowAnimation": True,
        "uiautomator2ServerLaunchTimeout": 300000,
    }
    # 豆包未采样到固定 Activity，交给系统解析默认入口，避免写错导致启动失败
    if Platform.DOUBAO.activity:
        desired_caps["appActivity"] = Platform.DOUBAO.activity

    device = Device(device_name=args.deviceName, adb_port=args.adbPort)
    driver = Driver(
        device=device,
        appium_url=args.appium_url,
        job_id=args.job_id,
        desired_caps=desired_caps,
        app_name=Platform.DOUBAO.app_name,
        app_version='1.0.0',
        task_name=register_task_name("豆包GEO搜索", "Doubao GEO Search"),
        session_rebuild_minutes=args.session_rebuild_minutes or 15,
    )

    biz = DoubaoGeoSearch(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=biz.run_flow)

