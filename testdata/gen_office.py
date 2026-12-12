"""生成 Office 转 PDF 的测试文件（testdata/manual/07-Office/）：Word、Excel、PowerPoint 各一个。

需要 python-docx、openpyxl、python-pptx：pip install python-docx openpyxl python-pptx
"""
import os

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.shared import Pt, RGBColor
from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from pptx import Presentation
from pptx.util import Inches
from pptx.util import Pt as PPt

OUT = os.path.join(os.path.dirname(__file__), "manual", "07-Office")
os.makedirs(OUT, exist_ok=True)

# ---------- Word：标题、正文、表格、两页 ----------
d = Document()
st = d.styles["Normal"]
st.font.name = "宋体"
st.element.rPr.rFonts.set("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}eastAsia", "宋体")
st.font.size = Pt(12)
h = d.add_heading("关于开展文档处理效率提升工作的通知", level=1)
h.alignment = WD_ALIGN_PARAGRAPH.CENTER
d.add_heading("一、工作目标", level=2)
d.add_paragraph("为贯彻落实年度工作部署，进一步提升文档处理效率，现将有关事项通知如下。各部门应结合实际情况，认真组织实施，确保各项任务按期完成。")
p = d.add_paragraph("特别提醒：")
r = p.add_run("涉及合同、财务等重要文件的修改，必须保留原件备份。")
r.bold = True
r.font.color.rgb = RGBColor(0xC0, 0x00, 0x00)
d.add_heading("二、采购清单", level=2)
t = d.add_table(rows=1, cols=4)
t.style = "Table Grid"
for i, x in enumerate(["序号", "项目名称", "数量", "备注"]):
    t.rows[0].cells[i].text = x
for row in [("1", "笔记本电脑", "12", "研发部使用"), ("2", "激光打印机", "3", "含三年保修"), ("3", "办公软件授权", "50", "按年订阅")]:
    cs = t.add_row().cells
    for i, x in enumerate(row):
        cs[i].text = x
d.add_heading("三、时间安排", level=2)
for i in range(1, 16):
    d.add_paragraph(f"第 {i} 周：完成第 {i} 阶段的工作，并提交周报。", style="List Number")
d.add_page_break()
d.add_heading("四、联系方式", level=2)
d.add_paragraph("联系人：王五，电话：010-12345678。（这是第 2 页，转换后 PDF 里应有书签「一、工作目标」等）")
d.save(os.path.join(OUT, "通知.docx"))

# ---------- Excel：两个工作表 ----------
wb = Workbook()
ws = wb.active
ws.title = "采购清单"
thin = Side(style="thin", color="888888")
ws.append(["序号", "项目名称", "数量", "单价", "金额", "备注"])
rows = [(1, "笔记本电脑", 12, 6800), (2, "激光打印机", 3, 2150), (3, "办公软件授权", 50, 399), (4, "会议室显示屏", 2, 9600)]
for no, name, n, price in rows:
    r = ws.max_row + 1
    ws.append([no, name, n, price, f"=C{r}*D{r}", ""])
ws.append(["", "合计", "", "", f"=SUM(E2:E{ws.max_row})", ""])
for row in ws.iter_rows(min_row=1, max_row=ws.max_row):
    for c in row:
        c.border = Border(left=thin, right=thin, top=thin, bottom=thin)
        c.alignment = Alignment(horizontal="center")
for c in ws[1]:
    c.font = Font(bold=True)
    c.fill = PatternFill("solid", fgColor="DDEBF7")
for col, w in zip("ABCDEF", [6, 16, 8, 10, 12, 14]):
    ws.column_dimensions[col].width = w
ws2 = wb.create_sheet("说明")
ws2["A1"] = "第二个工作表：转换后应该是 PDF 的第 2 页。"
wb.save(os.path.join(OUT, "采购清单.xlsx"))

# ---------- PowerPoint：三页 ----------
pr = Presentation()
pr.slide_width, pr.slide_height = Inches(13.333), Inches(7.5)
s = pr.slides.add_slide(pr.slide_layouts[0])
s.shapes.title.text = "2026 年度工作汇报"
s.placeholders[1].text = "PDFTool 测试用演示文稿"
for title, items in [("一、完成情况", ["文档处理效率提升 30%", "完成 8 个项目", "客户满意度 96%"]), ("二、明年计划", ["推广到华东、华南", "上线 OCR 识别", "按季度复盘"])]:
    s = pr.slides.add_slide(pr.slide_layouts[1])
    s.shapes.title.text = title
    tf = s.placeholders[1].text_frame
    tf.text = items[0]
    for x in items[1:]:
        tf.add_paragraph().text = x
    for para in tf.paragraphs:
        for run in para.runs:
            run.font.size = PPt(28)
pr.save(os.path.join(OUT, "工作汇报.pptx"))
print("已生成", os.listdir(OUT))
