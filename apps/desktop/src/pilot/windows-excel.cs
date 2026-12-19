// Compiled alongside windows.cs inside the same MTA helper. Late binding keeps
// the helper usable without Office installed. No workbook contents enter IPC.
public static partial class PilotWindows {
    sealed class ExcelFailure : Exception { public ExcelFailure(string reason) : base(reason) {} }
    sealed class Preview {
        public string WindowId, Book, Source, Result;
        public double? Threshold;
        public int Bars;
    }
    static readonly List<Preview> previews = new List<Preview>();

    // Pure data transform. COM tables are one-based. New sheets contain literals
    // only: do not transplant formulas, links, VBA, or turn data into formulas.
    public sealed class Analysis {
        public object[,] Cells;
        public int Column, Bars, Highlighted;
    }

    // Neutralize formula-triggering prefixes (=, +, -, @, tab, CR) without
    // polluting ordinary text cells or stacking quotes across chained runs.
    static bool IsFormulaTrigger(string text) {
        if (String.IsNullOrEmpty(text)) return false;
        char first = text[0];
        if (first == '=' || first == '+' || first == '-' || first == '@' || first == '\t' || first == '\r')
            return true;
        string trimmed = text.TrimStart();
        if (trimmed.Length > 0) {
            char head = trimmed[0];
            if (head == '=' || head == '+' || head == '-' || head == '@') return true;
        }
        return false;
    }

    static string SafeLiteral(string text) {
        return IsFormulaTrigger(text) ? "'" + text : text;
    }

    public static Analysis Analyze(object[,] values, bool percentFormat, int previousBars, double? threshold, Request req) {
        int rows = values.GetLength(0), cols = values.GetLength(1);
        int column = 0;
        for (int j = 1; j <= cols; j++) {
            if (Convert.ToString(values[1, j]).Trim() != "完成率") continue;
            if (column != 0) throw new ExcelFailure("有多列叫「完成率」，请先区分列名");
            column = j;
        }
        if (column == 0) throw new ExcelFailure("请选中表格中的任意单元格，第一行需包含「完成率」列");
        bool hasBars = previousBars == cols && Convert.ToString(values[1, cols]) == "完成率进度";
        int bars = hasBars ? cols : 0;
        if (!hasBars && req.op == "bars") bars = ++cols;
        var rates = new double?[rows + 1];
        var asPercent = new bool[rows + 1];
        var order = new List<int>();
        bool whole = false;
        int valid = 0;
        for (int i = 2; i <= rows; i++) {
            order.Add(i);
            var raw = values[i, column];
            if (raw == null || (raw is string && String.IsNullOrWhiteSpace((string)raw))) continue;
            double value;
            if (raw is double) value = (double)raw;
            else {
                var text = Convert.ToString(raw).Trim().Replace('％', '%');
                asPercent[i] = text.EndsWith("%");
                if (asPercent[i]) text = text.Substring(0, text.Length - 1);
                if (!(raw is string) || !Double.TryParse(text, System.Globalization.NumberStyles.Float,
                    System.Globalization.CultureInfo.InvariantCulture, out value) || Double.IsNaN(value) || Double.IsInfinity(value))
                    throw new ExcelFailure("请先检查「完成率」列，第 " + i + " 行不是数值或百分比");
            }
            if (!asPercent[i] && !percentFormat && Math.Abs(value) > 5) whole = true;
            rates[i] = value;
            valid++;
        }
        if (valid == 0) throw new ExcelFailure("「完成率」列没有可分析的数字");
        int highlighted = 0;
        for (int i = 2; i <= rows; i++) {
            if (whole && !asPercent[i] && rates[i].HasValue && rates[i] != 0 && Math.Abs(rates[i].Value) < 1)
                throw new ExcelFailure("请先统一「完成率」列的数字和百分比格式");
            if (asPercent[i] || whole) rates[i] /= 100;
            if (threshold.HasValue && rates[i] < threshold.Value / 100) highlighted++;
        }
        if (req.op == "sort") order.Sort(delegate(int a, int b) {
            int diff = 0;
            if (!rates[a].HasValue || !rates[b].HasValue) diff = rates[b].HasValue.CompareTo(rates[a].HasValue);
            else diff = rates[a].Value.CompareTo(rates[b].Value) * (req.descending ? -1 : 1);
            return diff == 0 ? a.CompareTo(b) : diff;
        });
        order.Insert(0, 1);
        var result = new object[rows, cols];
        for (int i = 0; i < rows; i++) {
            int source = order[i];
            for (int j = 1; j <= cols; j++) {
                object cell;
                if (i == 0 && (j == column || j == bars)) {
                    result[0, j - 1] = j == column ? "完成率" : "完成率进度";
                    continue;
                }
                if (j == bars) cell = rates[source];
                else if (j == column) cell = rates[source];
                else cell = values[source, j];
                result[i, j - 1] = cell is string ? SafeLiteral((string)cell) : cell;
            }
        }
        return new Analysis { Cells = result, Column = column, Bars = bars, Highlighted = highlighted };
    }

    static object Excel(Request req, IntPtr hwnd) {
        try {
            int pid;
            GetWindowThreadProcessId(hwnd, out pid);
            using (var p = Process.GetProcessById(pid)) {
                if (!String.Equals(p.ProcessName, "EXCEL", StringComparison.OrdinalIgnoreCase))
                    throw new ExcelFailure("请先切到 Excel，选中需要分析的表格");
            }
            return ExcelActive(req, hwnd);
        } catch (Failure) { throw; }
        catch (ExcelFailure) { throw; }
        catch (Exception) {
            throw new ExcelFailure("请检查 Excel 是否可编辑，退出单元格编辑后再试；原表未改写");
        } finally {
            // The helper is long-lived. Do not pin Excel with retained COM wrappers.
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
        }
    }

    static object ExcelActive(Request req, IntPtr hwnd) {
        dynamic app = Marshal.GetActiveObject("Excel.Application");
        if (Convert.ToInt64(app.Hwnd) != hwnd.ToInt64() || !((bool)app.Ready))
            throw new ExcelFailure("请切到要处理的 Excel 窗口，退出单元格编辑后再试");
        dynamic book = app.ActiveWorkbook;
        if (book == null || (bool)book.HasVBProject || (bool)book.ReadOnly || (bool)book.ProtectStructure)
            throw new ExcelFailure("请选择可编辑、不含宏且未锁定结构的 Excel 工作簿");
        dynamic sheet = app.ActiveSheet;
        string path = book.FullName;
        string name = sheet.Name;
        var last = previews.Count > 0 ? previews[previews.Count - 1] : null;
        if (last != null && (last.WindowId != observed || last.Book != path || last.Result != name)) last = null;
        if (req.op == "undo") {
            if (last == null) throw new ExcelFailure("请先切回刚生成的从简分析表，再撤销");
            Front(req);
            book.Worksheets[last.Source].Activate();
            if ((string)app.ActiveSheet.Name != last.Source) throw new ExcelFailure("请手动切回上一张表");
            previews.RemoveAt(previews.Count - 1);
            return new { ok = true, message = "已回到上一张表，分析副本仍保留" };
        }

        if ((int)app.Selection.Areas.Count != 1) throw new ExcelFailure("请只选择一个连续表格区域");
        dynamic data = app.ActiveCell.CurrentRegion;
        int rows = data.Rows.Count, cols = data.Columns.Count;
        if (rows < 2 || rows > 10001 || cols > 100 || rows * cols > 100000)
            throw new ExcelFailure("请选择有标题和数据的表格，最多 1 万行、100 列、10 万个单元格");
        object[,] values = (object[,])data.Value2;
        var formats = new string[cols + 1];
        var textColumn = new bool[cols + 1];
        bool percent = false;
        for (int col = 1; col <= cols; col++) {
            if (Cancelled()) throw new Failure("PILOT_WINDOW_CHANGED");
            formats[col] = data.Cells[2, col].Resize[rows - 1, 1].NumberFormat as string;
            if (Convert.ToString(values[1, col]).Trim() == "完成率" && formats[col] != null)
                percent = formats[col].Contains("%");
            bool hasString = false, hasNonString = false;
            for (int r = 2; r <= rows; r++) {
                object cellVal = values[r, col];
                if (cellVal == null) continue;
                if (cellVal is string) hasString = true;
                else { hasNonString = true; break; }
            }
            textColumn[col] = formats[col] == "@" || (hasString && !hasNonString && (formats[col] == null || formats[col] == "General"));
        }
        double? threshold = req.op == "highlight" ? (double?)req.threshold : last == null ? null : last.Threshold;
        var view = Analyze(values, percent, last == null ? 0 : last.Bars, threshold, req);
        Front(req);
        if (Convert.ToInt64(app.Hwnd) != hwnd.ToInt64() || (string)app.ActiveWorkbook.FullName != path ||
            (string)app.ActiveSheet.Name != name || (string)app.ActiveCell.CurrentRegion.Address != (string)data.Address)
            throw new Failure("PILOT_TARGET_CHANGED");

        // Each operation writes a new sheet only. No in-place sort, old format
        // deletion, clipboard replacement, Save, or call to a workbook macro.
        dynamic output = book.Worksheets.Add(Type.Missing, sheet, 1);
        string result = "从简分析 " + DateTime.Now.ToString("HHmmssfff");
        output.Name = result;
        dynamic range = output.Cells[1, 1].Resize[rows, view.Cells.GetLength(1)];
        if (Cancelled()) throw new Failure("PILOT_WINDOW_CHANGED");
        // Mark header row and pure-text columns as text before Value2 assignment so
        // Excel preserves raw strings without auto-coercion or leading-quote pollution.
        range.Rows[1].NumberFormat = "@";
        for (int j = 1; j <= cols; j++) {
            if (Cancelled()) throw new Failure("PILOT_WINDOW_CHANGED");
            if (j != view.Column && j != view.Bars && textColumn[j])
                output.Cells[2, j].Resize[rows - 1, 1].NumberFormat = "@";
        }
        range.Value2 = view.Cells;
        if ((string)output.Cells[1, view.Column].Value2 != "完成率")
            throw new ExcelFailure("请检查新分析表的数据，原表已保留");
        range.Rows[1].Font.Bold = true;
        for (int j = 1; j <= cols; j++) {
            if (Cancelled()) throw new Failure("PILOT_WINDOW_CHANGED");
            if (formats[j] != null && !textColumn[j]) output.Cells[2, j].Resize[rows - 1, 1].NumberFormat = formats[j];
        }
        dynamic rates = output.Cells[2, view.Column].Resize[rows - 1, 1];
        rates.NumberFormat = "0.0%";
        if (threshold.HasValue) {
            // Only numeric cells; blanks must not be mistaken for 0%.
            // SpecialCells expands a one-cell range to the whole sheet.
            dynamic cells = rows == 2 ? rates : rates.SpecialCells(2, 1); // xlCellTypeConstants / xlNumbers
            dynamic rule = cells.FormatConditions.Add(1, 6, threshold.Value / 100); // xlCellValue, xlLess
            rule.Interior.Color = 0x99F2FF;
        }
        range.Columns.AutoFit();
        if (view.Bars > 0) {
            dynamic progress = output.Cells[2, view.Bars].Resize[rows - 1, 1];
            dynamic bar = progress.FormatConditions.AddDatabar();
            bar.MinPoint.Modify(0, 0); // xlConditionValueNumber
            bar.MaxPoint.Modify(0, 1);
            bar.ShowValue = false;
            bar.BarColor.Color = 0x7AA950;
            progress.ColumnWidth = 24;
        }
        Front(req);
        if ((string)app.ActiveSheet.Name != result) throw new Failure("PILOT_WINDOW_CHANGED");
        previews.Add(new Preview { WindowId = observed, Book = path, Source = name, Result = result,
            Threshold = threshold, Bars = view.Bars });
        if (previews.Count > 20) previews.RemoveAt(0);
        string message = req.op == "highlight" ? "已标黄 " + view.Highlighted + " 个低于 " + req.threshold + "% 的完成率"
            : req.op == "bars" ? "已添加完成率进度条" : "已按完成率" + (req.descending ? "降序" : "升序") + "排列";
        return new { ok = true, message = message + " · 已生成分析副本，原表保留" };
    }
}
