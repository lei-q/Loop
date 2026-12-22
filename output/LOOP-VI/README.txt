LOOP  /  品牌视觉识别系统  01
通用提案。产品编号与色值供选择，尚未绑定实际产品。

先看 LOOP-Overview.png 和 15 页 LOOP-VI.pdf。LOOP-Guide.html 可离线浏览，06-Guide 内含逐页 SVG。
双击 LOOP-Studio.html 即可在本机改色，选择产品名组合可编辑名称，选封面可换标题。无需联网。换色后请分别导出 SVG 或 PNG，关闭页面前保存所需结果。
深底和浅底的预设色会自动切换。自填十六进制颜色保持不变。默认色仅代表当前的 LOOP 图形。

01-Logo  文件名 dark 表示放在深底上，light 表示放在浅底上。black / white 为纯黑 / 纯白。micro 用于 16–19 px。
02-Graphics  回环配深底，并行配薄荷绿底，刻度配浅底。不要用辅助图形取代标志。
03-Digital  头像、壁纸、官网首屏与启动画面。官网首屏为视觉提案。
04-Campaign  竖版封面、横幅与演示文稿封面。文案可替换。
05-Print  名片、工牌和圆贴为 RGB 设计稿，SVG 以毫米标注成品尺寸，PNG 用于预览。请替换示例信息，印前按印厂要求转曲、补出血、打样和校色。
06-Guide  每一页手册的可编辑 SVG。
07-Family  五套示例色分别含深浅底标志、应用图标与头像。colours.json 和 colours.css 提供色值。将 symbol-inline.svg 内联后，可由外层元素 data-loop-product="02" 选色，同一元素加 data-surface="light" 选择浅底版本。圆环跟随文字颜色。
字体  图形字标已矢量化。模板使用 MiSans 和 Consolas，未附字体文件。其他设备的替代字体可能改变字宽，定稿以 PNG 或 PDF 为准。