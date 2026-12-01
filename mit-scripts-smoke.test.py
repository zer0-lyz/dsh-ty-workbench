import os, subprocess, sys, tempfile, unittest
from pathlib import Path
import openpyxl

ROOT = Path(__file__).parent / 'resources' / 'print-format-skills'
RESTORE = ROOT / 'asset-link-restore/scripts/restore_links.py'
DETAIL = ROOT / 'appraisal-detail-print-format/scripts/adjust_appraisal_detail_print.py'
DECLARE = ROOT / 'appraisal-declaration-print-format/scripts/adjust_appraisal_declaration_print.py'

class Smoke(unittest.TestCase):
    def run_script(self, *args):
        result = subprocess.run([sys.executable, *map(str, args)], capture_output=True, text=True, env={**os.environ, 'PYTHONDONTWRITEBYTECODE': '1'})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def make(self, path):
        wb = openpyxl.Workbook()
        top = wb.active; top.title = '1-汇总表'
        top['A4'] = '资产总计'; top['D4'] = 100; top['E4'] = 120
        cls = wb.create_sheet('2-分类汇总'); cls['A4'] = '资产总计'; cls['C4'] = 100; cls['D4'] = 120
        for name in ('3-流动资产汇总', '4-非流动资产汇总', '5-流动负债汇总', '6-非流动负债汇总'):
            ws = wb.create_sheet(name); ws['A8'] = '合计'; ws['D8'] = 0; ws['E8'] = 0
        category = wb['3-流动资产汇总']
        category['A7'] = '3-1-1'; category['C7'] = '模拟物品'; category['D7'] = 100; category['E7'] = 120
        leaf = wb.create_sheet('3-1-1模拟明细')
        leaf['A1'] = '模拟资产评估明细表'
        leaf['A5'] = '序号'; leaf['B5'] = '名称'; leaf['C5'] = '账面价值'; leaf['D5'] = '评估价值'
        leaf['A7'] = 1; leaf['B7'] = '模拟物品'; leaf['C7'] = 100; leaf['D7'] = 120
        leaf['A8'] = '合计'; leaf['C8'] = 100; leaf['D8'] = 120
        wb.save(path)

    def test_script_contracts(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp); source = tmp / 'mock.xlsx'; self.make(source)
            self.run_script(RESTORE, source)
            restored = tmp / 'mock_链接恢复.xlsx'; self.assertTrue(restored.is_file())
            self.assertTrue((tmp / 'mock_链接恢复对比报告.xlsx').is_file())
            wb = openpyxl.load_workbook(restored)
            self.assertEqual(wb['3-1-1模拟明细']['B7'].value, '模拟物品')
            self.assertEqual(wb['3-流动资产汇总']['D7'].value, "='3-1-1模拟明细'!C8")
            wb.close()
            self.run_script(DETAIL, restored, '--no-backup')
            wb = openpyxl.load_workbook(restored); self.assertEqual(wb['3-1-1模拟明细'].page_setup.orientation, 'landscape'); wb.close()
            decl = tmp / 'declaration.xlsx'; self.make(decl)
            self.run_script(DECLARE, decl, '--no-backup', '--skip-fill')
            wb = openpyxl.load_workbook(decl); ws = wb['3-1-1模拟明细']
            self.assertEqual(ws['A1'].value, '模拟资产评估申报明细表')
            self.assertTrue(ws.column_dimensions['D'].hidden)
            self.assertEqual(ws['B7'].value, '模拟物品')
            self.assertEqual(ws.max_row, 8)
            wb.close()
            self.assertNotEqual(subprocess.run([sys.executable, str(RESTORE)], capture_output=True).returncode, 0)

if __name__ == '__main__': unittest.main()
