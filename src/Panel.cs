// The Limit Pause window: shows limits and spending, saves the pause settings.
// It does not stop anything itself. Chats are held by the mod inside Claude Code, so the window can be closed.
// The data comes from collect.mjs. To check the looks: --view data.json --shot picture.png [light|dark] [en|ru]
// plus what to show: --tab period, --history weeks, --back weeks ago, --bar column number, --speed limit, --hour column number.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

[assembly: AssemblyTitle("Limit Pause")]
[assembly: AssemblyProduct("Limit Pause")]
[assembly: AssemblyVersion("2.4.0.0")]
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8", FrameworkDisplayName = ".NET Framework 4.8")]

class LimitRow
{
    public string Key;
    public FrameworkElement Root;
    public TextBlock Title, Used, Reset, Split, OnText;
    public ColumnDefinition Mine, Other, Free;
    public Slider Limit;
    public CheckBox On;
    public RadioButton Pick;       // its row in the speed card, chooses the limit for the charts
    public TextBlock Rate, Ahead;
    public double? Now;    // how much is used now
    public double? Until;  // when the limit resets
    public double? Speed;  // percent per hour
    public double At;      // when it was measured
    public string Name;
}

class Panel
{
    const string Fable = "seven_day_fable";
    static readonly string Home = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string ConfigPath = Path.Combine(Home, "config.json");

    // English or Russian. The choice in config.json wins, otherwise Windows decides.
    static bool isRussian = PickRussian();
    static bool PickRussian()
    {
        try
        {
            var saved = Regex.Match(File.ReadAllText(ConfigPath, Encoding.UTF8), "\"lang\"\\s*:\\s*\"(\\w+)\"");
            if (saved.Success) return saved.Groups[1].Value == "ru";
        }
        catch { }
        return CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "ru" || CultureInfo.CurrentCulture.TwoLetterISOLanguageName == "ru";
    }
    static CultureInfo Culture { get { return CultureInfo.GetCultureInfo(isRussian ? "ru-RU" : "en-US"); } }
    static string T(string english, string russian) { return isRussian ? russian : english; }

    readonly Window window;
    readonly List<LimitRow> rows = new List<LimitRow>();
    readonly Dictionary<string, RadioButton> tabs = new Dictionary<string, RadioButton>();
    readonly DispatcherTimer saveSoon = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(250) };
    Dictionary<string, object> view;
    bool isLoading = true, isBusy, hasConfig, isPaceOld, isHistoryOld;
    DateTime paceAt, historyAt; // when the charts were drawn
    int shift;                  // how many weeks back the history shows
    string picked, pickedName;  // the chosen column: "day:start", "week:start" or "pace:limit"
    double pickedAt;            // the middle of a chosen column of the speed charts, which move with time
    Dictionary<string, object> pickedStats;

    TElement Find<TElement>(string name) where TElement : class { return (TElement)window.FindName(name); }

    static object LoadXaml(string name)
    {
        using (var s = Assembly.GetExecutingAssembly().GetManifestResourceStream(name)) return XamlReader.Load(s);
    }

    Panel(string theme)
    {
        window = (Window)LoadXaml("panel.xaml");
        window.Title = T("Limit Pause", "Пауза Claude");
        ApplyTheme(theme);
        ApplyTexts();
        AddLimit("five_hour", T("5 hours", "5 часов"), new Thickness(0, 0, 0, 20));
        AddLimit("seven_day", T("Week", "Неделя"), new Thickness(0, 0, 0, 20));
        AddLimit(Fable, T("Week, Fable", "Неделя, Fable"), new Thickness(0));
        AddLegend(Find<TextBlock>("Legend"), "Mine", T("this PC", "этот компьютер") + "    ");
        AddLegend(Find<TextBlock>("Legend"), "Other", T("other devices", "другие устройства"));
        tabs["five_hour"] = Find<RadioButton>("TabFive");
        tabs["today"] = Find<RadioButton>("TabToday");
        tabs["seven_day"] = Find<RadioButton>("TabWeek");
        tabs["month"] = Find<RadioButton>("TabMonth");
        foreach (var t in tabs.Values) t.Checked += delegate { picked = null; if (view != null) ShowHistory(); ShowPace(); ShowPeriod(); };
        foreach (string name in new[] { "TabDays", "TabWeeks" }) Find<RadioButton>(name).Checked += delegate { if (view != null) ShowHistory(); };
        Find<Button>("Earlier").Click += delegate { shift++; ShowHistory(); };
        Find<Button>("Later").Click += delegate { shift--; ShowHistory(); };
        Find<Canvas>("Pace").SizeChanged += delegate { ShowPace(); };
        Find<Canvas>("Pace").MouseLeave += delegate { if (isPaceOld) ShowPace(); };
        Find<Grid>("Bars").MouseLeave += delegate { if (isHistoryOld) ShowHistory(); };
        OnToggle(Find<CheckBox>("On"), delegate { });
        saveSoon.Tick += delegate { saveSoon.Stop(); Save(); };
        window.MaxHeight = SystemParameters.WorkArea.Height;
        ShowState();
    }

    void ApplyTexts()
    {
        var texts = new[]
        {
            "S_Switch", T("Pause is on", "Пауза включена"),
            "S_Limits", T("Account limits", "Лимиты аккаунта"),
            "S_History", T("How the weekly limit was spent", "Как тратился недельный лимит"),
            "S_Speed", T("Speed", "Скорость расхода"),
            "S_ByDay", T("By day", "По дням"), "S_ByWeek", T("By week", "По неделям"),
            "S_Earlier", T("One week earlier", "Неделей раньше"), "S_Later", T("One week later", "Неделей позже"),
            "S_Five", T("5 hours", "5 часов"), "S_Today", T("Today", "Сегодня"), "S_Week", T("Week", "Неделя"), "S_Month", T("30 days", "30 дней"),
            "S_Messages", T("messages", "сообщений"), "S_MessagesNote", T("Messages that you sent.", "Сообщения, которые отправил ты."),
            "S_Requests", T("requests", "запросов"), "S_RequestsNote", T("Requests to Claude. Each step of its work is a separate request.", "Запросы к Claude. Каждый шаг его работы — отдельный запрос."),
            "S_Tokens", T("tokens", "токенов"),
            "S_Prices", T("at API prices", "по ценам API"), "S_PricesNote", T("What this would cost at API prices. Your subscription is not charged for it.", "Столько это стоило бы по ценам API. С подписки эти деньги не списываются.")
        };
        for (int i = 0; i < texts.Length; i += 2) window.Resources[texts[i]] = texts[i + 1];
    }

    void AddLimit(string key, string title, Thickness margin)
    {
        var root = (Grid)LoadXaml("limit.xaml");
        root.Margin = margin;
        var r = new LimitRow
        {
            Key = key, Root = root, Name = title,
            Title = (TextBlock)root.FindName("Title"), Used = (TextBlock)root.FindName("Used"),
            Reset = (TextBlock)root.FindName("Reset"), Split = (TextBlock)root.FindName("Split"), OnText = (TextBlock)root.FindName("OnText"),
            Mine = (ColumnDefinition)root.FindName("MineColumn"), Other = (ColumnDefinition)root.FindName("OtherColumn"), Free = (ColumnDefinition)root.FindName("FreeColumn"),
            Limit = (Slider)root.FindName("Limit"), On = (CheckBox)root.FindName("On")
        };
        r.Title.Text = title;
        r.Used.Text = "…";
        AutomationProperties.SetName(r.Limit, title + T(": pause threshold in percent", ": порог паузы в процентах"));
        r.Limit.ValueChanged += delegate
        {
            if (r.Limit.Value < 1) { r.Limit.Value = 1; return; }
            ShowThreshold(r);
            if (!isLoading) { ShowState(); ShowSpeed(); saveSoon.Stop(); saveSoon.Start(); }
        };
        OnToggle(r.On, delegate { ShowThreshold(r); });
        rows.Add(r);
        Find<StackPanel>("Limits").Children.Add(root);
        AddSpeed(r);
    }

    void AddSpeed(LimitRow r)
    {
        var line = new Grid();
        foreach (double width in new[] { 1.0, 1.05, 1.6 }) line.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(width, GridUnitType.Star) });
        var name = new TextBlock { Text = r.Name };
        r.Rate = new TextBlock();
        r.Ahead = Note("");
        r.Ahead.TextWrapping = TextWrapping.NoWrap;
        r.Ahead.TextAlignment = TextAlignment.Right;
        name.SetResourceReference(TextBlock.ForegroundProperty, "Ink");
        Grid.SetColumn(r.Rate, 1);
        Grid.SetColumn(r.Ahead, 2);
        line.Children.Add(name); line.Children.Add(r.Rate); line.Children.Add(r.Ahead);
        r.Pick = new RadioButton { GroupName = "Speed", Style = (Style)window.Resources["Tab"], Padding = new Thickness(12, 3, 12, 3), Content = line, IsChecked = rows.Count == 1 };
        r.Pick.Checked += delegate { ShowPace(); };
        r.Pick.ToolTip = T("The 5-hour speed is measured over the last hour, the weekly ones over the last day. On the right is when your threshold is reached at this speed.\nClick to see the charts for this limit.",
            "Скорость за 5 часов считается по последнему часу, за неделю — по последним суткам. Справа — когда при такой скорости будет достигнут твой порог.\nНажми, чтобы увидеть графики этого лимита.");
        Find<StackPanel>("Speeds").Children.Add(r.Pick);
    }

    // Checked and Unchecked rather than Click: that way the mouse, the keyboard and accessibility tools all work.
    void OnToggle(CheckBox box, Action also)
    {
        RoutedEventHandler changed = delegate { also(); if (isLoading) return; ShowState(); ShowSpeed(); Save(); };
        box.Checked += changed;
        box.Unchecked += changed;
    }

    static void ShowThreshold(LimitRow r)
    {
        bool on = r.On.IsChecked == true;
        string percent = (int)r.Limit.Value + "%";
        r.OnText.Text = !on ? T("Never pause", "Не ставить на паузу")
            : r.Key == Fable ? T("Pause Fable chats at ", "Ставить чаты на Fable на паузу от ") + percent
            : T("Pause at ", "Ставить на паузу от ") + percent;
        r.Limit.Opacity = on ? 1 : 0.3;
        r.Limit.IsEnabled = on;
    }

    // --- Looks ---

    static bool IsSystemLight()
    {
        try
        {
            var v = Microsoft.Win32.Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1);
            return !(v is int) || (int)v != 0;
        }
        catch { return true; }
    }

    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

    void ApplyTheme(string theme)
    {
        bool light = theme == "light" || theme == null && IsSystemLight();
        var colors = light
            ? new[] { "Bg", "#F5F4F0", "Card", "#FFFFFF", "Ink", "#23211E", "Muted", "#6A665E", "Track", "#E6E3DB", "Mine", "#C65D3B", "Other", "#8F9BA8", "Change", "#7A5CC0", "Good", "#2E7D5B", "Dot", "#FFFFFF", "Warm", "#FBE9C8", "Hover", "#F1EFE9", "Line", "#D8D4CA", "Alert", "#A04A00" }
            : new[] { "Bg", "#1C1B1A", "Card", "#282624", "Ink", "#F1EEE8", "Muted", "#ACA79D", "Track", "#3D3A37", "Mine", "#E07B57", "Other", "#7F8C9A", "Change", "#A98BE0", "Good", "#3F9A72", "Dot", "#FFFFFF", "Warm", "#4A3A1C", "Hover", "#322F2D", "Line", "#4A4642", "Alert", "#F0B454" };
        for (int i = 0; i < colors.Length; i += 2)
        {
            var b = new SolidColorBrush((Color)ColorConverter.ConvertFromString(colors[i + 1]));
            b.Freeze();
            window.Resources[colors[i]] = b;
        }
        window.SourceInitialized += delegate
        {
            int dark = light ? 0 : 1;
            try { DwmSetWindowAttribute(new WindowInteropHelper(window).Handle, 20, ref dark, 4); } catch { }
        };
    }

    // --- Data ---

    static Dictionary<string, object> Obj(object o) { return o as Dictionary<string, object> ?? new Dictionary<string, object>(); }
    static ArrayList List(object o) { return o as ArrayList ?? new ArrayList(); }
    static object Get(Dictionary<string, object> d, string key) { object v; return d.TryGetValue(key, out v) ? v : null; }
    static bool Is(Dictionary<string, object> d, string key) { return Get(d, key) as bool? == true; }
    static double? Num(object o) { return o == null || o is string || o is bool ? (double?)null : Convert.ToDouble(o, CultureInfo.InvariantCulture); }
    static double NumOr(object o, double other) { return Num(o) ?? other; }
    static DateTime Local(double ms) { return new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(ms).ToLocalTime(); }

    static string Time(DateTime d) { return d.ToString("HH:mm", Culture); }

    // "at 18:00", "tomorrow at 00:20" or "Mon, Dec 28 at 18:00"
    static string When(double ms)
    {
        var d = Local(ms);
        string at = T("at ", "в ") + Time(d);
        if (d.Date == DateTime.Now.Date) return at;
        if (d.Date == DateTime.Now.Date.AddDays(1)) return T("tomorrow ", "завтра ") + at;
        return isRussian ? d.ToString("dd.MM", Culture) + " (" + d.ToString("ddd", Culture).ToLower(Culture) + ") " + at : d.ToString("ddd, MMM d", Culture) + " " + at;
    }

    // A forecast is not exact: five minutes within a day, only the date beyond it.
    static string Ahead(double ms)
    {
        ms = Math.Round(ms / 300e3) * 300e3;
        var d = Local(ms);
        if (d - DateTime.Now < TimeSpan.FromHours(24)) return When(ms);
        return isRussian ? d.ToString("dd.MM", Culture) + " (" + d.ToString("ddd", Culture).ToLower(Culture) + ")" : "on " + d.ToString("ddd, MMM d", Culture);
    }

    // The same moment after "until" or "as of", where English needs no "at" for today.
    static string Moment(double ms) { return !isRussian && Local(ms).Date == DateTime.Now.Date ? Time(Local(ms)) : When(ms); }

    static string Dates(double from, double to)
    {
        DateTime a = Local(from), b = Local(to);
        if (isRussian) return a.Month == b.Month ? a.Day + "–" + b.ToString("d MMMM", Culture) : a.ToString("d MMMM", Culture) + " – " + b.ToString("d MMMM", Culture);
        return a.ToString("MMM d", Culture) + (a.Month == b.Month ? "–" + b.Day : " – " + b.ToString("MMM d", Culture));
    }

    static string Count(double n)
    {
        if (n >= 1e9) return (n / 1e9).ToString("0.0", Culture) + T("B", " млрд");
        if (n >= 1e6) return (n / 1e6).ToString(n >= 1e8 ? "0" : "0.0", Culture) + T("M", " млн");
        if (n >= 1e4) return (n / 1e3).ToString("0", Culture) + T("K", " тыс.");
        return n.ToString("#,0", Culture);
    }

    static string Money(double n) { return "$" + n.ToString(n < 100 ? "0.00" : "#,0", Culture); }
    static string Percent(double n) { return n.ToString("0.#", Culture) + "%"; }
    static string Whole(double n) { return Math.Round(n).ToString(Culture) + "%"; }
    static string About(double n) { return "≈ " + Whole(n); }

    // Picks the word form: 1 чат, 2 чата, 5 чатов; 1 chat, 2 chats.
    static string Form(int n, string one, string few, string many)
    {
        if (!isRussian) return n == 1 ? one : many;
        int a = n % 10, b = n % 100;
        return a == 1 && b != 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
    }

    static string Title(object o) { return o == null ? T("Untitled chat", "Чат без названия") : Convert.ToString(o); }

    void Apply(Dictionary<string, object> next)
    {
        view = next;
        if (!hasConfig)
        {
            isLoading = true;
            var config = Obj(Get(view, "config"));
            Find<CheckBox>("On").IsChecked = Is(config, "on");
            foreach (var r in rows)
            {
                var c = Obj(Get(config, r.Key));
                r.On.IsChecked = Is(c, "on");
                r.Limit.Value = NumOr(Get(c, "limit"), 80);
                ShowThreshold(r);
            }
            isLoading = false;
            hasConfig = true;
        }
        var limits = Obj(Get(view, "limits"));
        double newest = 0;
        foreach (var r in rows)
        {
            var l = Obj(Get(limits, r.Key));
            double? used = Num(Get(l, "used")), local = Num(Get(l, "local")), reset = Num(Get(l, "resetsAt"));
            newest = Math.Max(newest, NumOr(Get(l, "time"), 0));
            bool known = Is(l, "known") && used.HasValue;
            r.Root.Visibility = Is(l, "isAbsent") ? Visibility.Collapsed : Visibility.Visible;
            r.Now = known ? used : null;
            r.Until = reset;
            r.Speed = Num(Get(l, "speed"));
            r.At = NumOr(Get(l, "time"), 0);
            r.Used.Text = known ? Percent(used.Value) : T("no data", "нет данных");
            r.Used.FontSize = known ? 22 : 14;
            r.Reset.Text = !known ? "" : reset.HasValue ? T("resets ", "сброс ") + When(reset.Value) : T("limit was reset", "лимит сброшен");
            double total = known ? Math.Min(100, used.Value) : 0, mine = Math.Min(total, local ?? 0);
            r.Mine.Width = new GridLength(mine, GridUnitType.Star);
            r.Other.Width = new GridLength(total - mine, GridUnitType.Star);
            r.Free.Width = new GridLength(100 - total, GridUnitType.Star);
            r.Split.Inlines.Clear();
            if (known && local.HasValue && total > 0)
            {
                AddLegend(r.Split, "Mine", About(mine) + "   ");
                AddLegend(r.Split, "Other", About(Math.Round(total) - Math.Round(mine)));
                r.Split.ToolTip = T("An estimate. Anthropic only reports the total for the account, so the split is worked out from the logs on this PC.\nIt is usually within a quarter of the true value, for Fable less so. \"Other devices\" also covers your phone and claude.ai.",
                    "Оценка. Anthropic показывает только общий процент аккаунта, поэтому доля считается по местным журналам.\nОшибка обычно не больше четверти, у Fable больше. «Другие устройства» — это и телефон, и claude.ai в браузере.");
            }
        }
        ShowState();
        ShowSpeed();
        // Redrawing a chart closes the tooltip on it, so a chart under the mouse waits for the mouse to leave, up to a minute.
        isPaceOld = isHistoryOld = true;
        var patience = TimeSpan.FromMinutes(1);
        if (!Find<Canvas>("Pace").IsMouseOver || DateTime.Now - paceAt > patience) ShowPace();
        if (!Find<Grid>("Bars").IsMouseOver || DateTime.Now - historyAt > patience) ShowHistory();
        ShowWaiting();
        ShowPeriod();
        Find<TextBlock>("Foot").Text = newest > 0
            ? NumOr(Get(view, "connected"), 0) == 0 ? T("Percentages are as of " + Moment(newest) + ".", "Проценты получены " + When(newest) + ".")
            : T("Percentages are as of " + Moment(newest) + ". Chats with the mod keep them up to date. You can close this window, the pause works without it.",
                "Проценты получены " + When(newest) + ", их обновляют чаты с модом. Окно можно закрыть, пауза работает и без него.")
            : T("No percentages yet. They arrive with the first reply in a chat opened after the installation.",
                "Процентов пока нет: они придут с первым ответом чата, открытого после установки.");
    }

    static void AddLegend(TextBlock to, string brush, string text)
    {
        var mark = new Run("■ ");
        mark.SetResourceReference(TextElement.ForegroundProperty, brush);
        to.Inlines.Add(mark);
        to.Inlines.Add(new Run(text));
    }

    void ShowState()
    {
        bool on = Find<CheckBox>("On").IsChecked == true;
        int active = rows.FindAll(r => r.On.IsChecked == true).Count;
        var full = rows.FindAll(r => r.On.IsChecked == true && r.Now.HasValue && r.Now.Value >= r.Limit.Value && r.Until.HasValue);
        double until = 0;
        foreach (var r in full) until = Math.Max(until, r.Until.Value);
        bool isOnlyFable = full.Count == 1 && full[0].Key == Fable;
        // Without a single chat that reports percentages the pause cannot work, and that must be impossible to miss.
        bool isBlind = on && active > 0 && view != null && NumOr(Get(view, "connected"), 0) == 0;
        Find<TextBlock>("State").Text = isBlind ? T("Pause is on, but cannot work yet", "Пауза включена, но пока не работает") : on && active > 0 ? T("Pause is on", "Пауза включена") : T("Pause is off", "Пауза выключена");
        Find<TextBlock>("State").SetResourceReference(TextBlock.ForegroundProperty, isBlind ? "Alert" : "Ink");
        Find<TextBlock>("StateNote").Text = isBlind ? T("No open chat reports percentages. Open a new chat, or type /reload-plugins in one that is already open.", "Ни один открытый чат не передаёт проценты. Открой новый чат или набери /reload-plugins в любом из открытых.")
            : !on ? T("Chats are never paused. You can still set the thresholds in advance.", "Чаты не останавливаются. Пороги можно выбрать заранее.")
            : active == 0 ? T("No limit is being watched, so chats are never paused.", "Все лимиты сняты с контроля, поэтому чаты не останавливаются.")
            : isOnlyFable ? T("The Fable threshold is reached: Fable chats wait until " + Moment(until) + ", other chats keep working.", "Порог Fable уже достигнут: чаты на Fable стоят до сброса " + When(until) + ", остальные работают.")
            : full.Count > 0 ? T("The threshold is reached: chats wait until " + Moment(until) + ". Raise the threshold to continue sooner.", "Порог уже достигнут: чаты стоят до сброса " + When(until) + ". Чтобы продолжить раньше, подними порог.")
            : T("Any chat stops at the threshold you set and resumes by itself after the reset.", "Любой чат остановится на выбранном пороге и сам продолжит после сброса лимита.");
    }

    // --- Speed ---

    void ShowSpeed()
    {
        foreach (var r in rows)
        {
            bool isWeek = r.Key != "five_hour";
            double limit = r.On.IsChecked == true ? r.Limit.Value : 100, used = r.Now ?? 0, speed = r.Speed ?? 0;
            string ahead = "";
            if (r.Speed.HasValue && r.Until.HasValue)
            {
                double at = speed > 0.02 ? r.At + (limit - used) / speed * 3600e3 : double.MaxValue;
                ahead = used >= limit ? T("threshold reached", "порог достигнут") : at >= r.Until.Value ? T("lasts until the reset", "до сброса хватит") : (int)limit + "% " + Ahead(at);
            }
            r.Rate.Text = !r.Speed.HasValue ? T("no fresh data", "нет свежих данных") : About(isWeek ? speed * 24 : speed) + (isWeek ? T(" a day", " в день") : T(" an hour", " в час"));
            r.Rate.SetResourceReference(TextBlock.ForegroundProperty, r.Speed.HasValue ? "Ink" : "Muted");
            Grid.SetColumnSpan(r.Rate, r.Speed.HasValue ? 1 : 2);
            r.Ahead.Text = ahead;
            AutomationProperties.SetName(r.Pick, r.Name + ": " + r.Rate.Text + (ahead == "" ? "" : ", " + ahead));
            r.Pick.Visibility = r.Root.Visibility;
            if (r.Pick.Visibility != Visibility.Visible && r.Pick.IsChecked == true) rows[0].Pick.IsChecked = true;
        }
    }

    // Two charts on one time axis: how much was spent in each hour or day, and how that differs from the one before.
    void ShowPace()
    {
        const double Left = 44, Top = 26, Tall = 80, Floor = Top + Tall, Half = 27, Zero = Floor + 35 + Half, End = Zero + Half;
        isPaceOld = false;
        paceAt = DateTime.Now;
        var box = Find<Canvas>("Pace");
        int focused = box.Children.IndexOf(Keyboard.FocusedElement as UIElement);
        box.Children.Clear();
        var r = rows.Find(x => x.Pick.IsChecked == true);
        if (view == null || r == null || box.ActualWidth < 200) return;
        bool isWeek = r.Key != "five_hour";
        var limit = Obj(Get(Obj(Get(view, "limits")), r.Key));
        var bars = List(Get(limit, "bars"));
        if (bars.Count == 0)
        {
            Put(box, Note(isWeek ? T("The charts appear after a day of readings.", "Графики появятся, когда накопятся сутки замеров.") : T("The charts appear after an hour of readings.", "Графики появятся, когда накопится час замеров.")), 0, 0);
            return;
        }
        int count = isWeek ? 14 : 24;
        double size = NumOr(Get(limit, "size"), 0), slot = (box.ActualWidth - Left) / count, wide = Math.Min(20, Math.Round(slot * 0.7));
        double most = 0, sharpest = 0;
        foreach (object o in bars)
        {
            most = Math.Max(most, Total(Obj(o)));
            sharpest = Math.Max(sharpest, Math.Abs(NumOr(Get(Obj(o), "change"), 0)));
        }
        double step = RoundUp(most / 3), top = Math.Max(1, Math.Ceiling(most / step)) * step, bound = RoundUp(Math.Max(sharpest, top / 5));

        // The columns to point at and click go first, so that everything else is drawn above them.
        for (int i = 0; i < bars.Count; i++)
        {
            var d = Obj(bars[i]);
            double from = NumOr(Get(d, "from"), 0), to = NumOr(Get(d, "to"), 0), middle = (from + to) / 2;
            string name = Period(from, to, isWeek);
            var column = new Button { Width = slot, Height = End - Top + 8, Style = (Style)window.Resources["Flat"], Padding = new Thickness(0), ToolTip = About(d, name, isWeek) };
            ToolTipService.SetInitialShowDelay(column, 100);
            ToolTipService.SetShowDuration(column, 60000);
            AutomationProperties.SetName(column, About(d, name, isWeek));
            if (picked == "pace:" + r.Key && from <= pickedAt && pickedAt < to) column.SetResourceReference(Control.BackgroundProperty, "Track");
            column.Click += delegate { pickedAt = middle; Pick("pace:" + r.Key, name, Obj(Get(d, "stats"))); };
            Put(box, column, Left + (count - bars.Count + i) * slot, Top - 4);
            if (i == focused) column.Focus();
        }

        Put(box, Small(isWeek ? T("Speed: percent spent per day", "Скорость: сколько процентов уходило за сутки") : T("Speed: percent spent per hour", "Скорость: сколько процентов уходило за час")), 0, 0);
        Put(box, Small(isWeek ? T("Acceleration: change from the day before", "Ускорение: разница с предыдущими сутками") : T("Acceleration: change from the hour before", "Ускорение: разница с предыдущим часом")), 0, Floor + 9);
        for (double v = step; v <= top * 1.001; v += step) Mark(box, Floor - v / top * Tall, Percent(v), Left);
        Mark(box, Zero - Half, "+" + Percent(bound), Left);
        Mark(box, Zero + Half, "−" + Percent(bound), Left);

        for (int i = 0; i < bars.Count; i++)
        {
            var d = Obj(bars[i]);
            double x = Left + (count - bars.Count + i) * slot + (slot - wide) / 2;
            double mine = NumOr(Get(d, "local"), 0) / top * Tall, others = NumOr(Get(d, "others"), 0) / top * Tall, change = NumOr(Get(d, "change"), 0) / bound * Half;
            Fill(box, "Mine", x, Floor - mine, wide, mine, others < 1 ? 2 : 0, 0);
            Fill(box, "Other", x, Floor - mine - others, wide, others, 2, 0).Opacity = Is(d, "isRough") ? 0.5 : 1;
            Fill(box, "Change", x, change > 0 ? Zero - change : Zero, wide, Math.Abs(change), change > 0 ? 2 : 0, change > 0 ? 0 : 2);
        }
        Fill(box, "Line", Left, Floor, box.ActualWidth - Left, 1, 0, 0);
        Fill(box, "Line", Left, Zero, box.ActualWidth - Left, 1, 0, 0);

        // Times under the charts. The right end is the last reading.
        double end = NumOr(Get(Obj(bars[bars.Count - 1]), "to"), 0), scale = (box.ActualWidth - Left) / (count * size);
        var now = Small(r.Speed.HasValue ? T("now", "сейчас") : When(end));
        now.Width = 160;
        now.TextAlignment = TextAlignment.Right;
        Put(box, now, box.ActualWidth - 160, End + 3);
        double free = box.ActualWidth - (r.Speed.HasValue ? 70 : 150);
        var last = Local(end);
        for (var t = isWeek ? last.Date.AddHours(12) : last.Date.AddHours(last.Hour / 6 * 6); ; t = isWeek ? t.AddDays(-3) : t.AddHours(-6))
        {
            double x = box.ActualWidth - (last - t).TotalMilliseconds * scale;
            if (x < Left + 10) break;
            if (x > free) continue;
            var text = Small(isWeek ? isRussian ? t.ToString("ddd d", Culture).ToLower(Culture) : t.ToString("ddd d", Culture) : Time(t));
            text.Width = 60;
            text.TextAlignment = TextAlignment.Center;
            Put(box, text, x - 30, End + 3);
        }
    }

    static double Total(Dictionary<string, object> bar) { return NumOr(Get(bar, "local"), 0) + NumOr(Get(bar, "others"), 0); }

    // The next round number for an axis.
    static double RoundUp(double n)
    {
        foreach (double v in new[] { 1.0, 2, 3, 5, 8, 10, 15, 20, 25, 30, 40, 50, 60, 80, 100, 120, 150, 200, 300, 500 }) if (v >= n) return v;
        return Math.Ceiling(n / 1000) * 1000;
    }

    static string Period(double from, double to, bool isLong)
    {
        DateTime a = Local(from), b = Local(to), today = DateTime.Now.Date;
        string date = T("MMM d", "d.MM");
        if (isLong) return a.ToString(date, Culture) + " " + Time(a) + " – " + b.ToString(date, Culture) + " " + Time(b);
        string day = a.Date == today ? T("today", "сегодня") : a.Date == today.AddDays(-1) ? T("yesterday", "вчера") : a.ToString(date, Culture);
        return day + " " + Time(a) + "–" + Time(b);
    }

    static string About(Dictionary<string, object> bar, string name, bool isWeek)
    {
        double total = Total(bar);
        double? mine = Num(Get(bar, "local")), change = Num(Get(bar, "change"));
        string text = name + "\n" + T("Speed ", "Скорость ") + About(total) + (isWeek ? T(" a day", " в день") : T(" an hour", " в час"));
        if (mine.HasValue && total >= 0.5) text += ": " + T("this PC ", "этот компьютер ") + About(mine.Value) + ", " + T("other devices ", "другие устройства ") + About(Math.Round(total) - Math.Round(mine.Value));
        if (change.HasValue)
        {
            double n = Math.Round(total) - Math.Round(total - change.Value);
            text += "\n" + T("Acceleration ", "Ускорение ") + (n > 0 ? "+" : n < 0 ? "−" : "") + Whole(Math.Abs(n)) + ": "
                + (n == 0 ? T("the same as ", "так же, как ") : n > 0 ? T("faster than ", "быстрее, чем ") : T("slower than ", "медленнее, чем "))
                + (isWeek ? T("the day before", "сутками раньше") : T("the hour before", "часом раньше"));
        }
        if (Is(bar, "isRough")) text += "\n" + T("There were hardly any readings, so what other devices spent is spread evenly.", "Замеров почти не было, поэтому расход других устройств разложен поровну.");
        return text;
    }

    static TextBlock Small(string text)
    {
        var t = Note(text);
        t.TextWrapping = TextWrapping.NoWrap;
        t.FontSize = 12;
        return t;
    }

    static void Put(Canvas box, FrameworkElement e, double x, double y)
    {
        Canvas.SetLeft(e, x);
        Canvas.SetTop(e, y);
        if (!(e is Button)) e.IsHitTestVisible = false;
        box.Children.Add(e);
    }

    static Border Fill(Canvas box, string brush, double x, double y, double width, double height, double above, double below)
    {
        var b = new Border { Width = width, Height = Math.Max(0, height), CornerRadius = new CornerRadius(above, above, below, below) };
        b.SetResourceReference(Border.BackgroundProperty, brush);
        Put(box, b, x, y);
        return b;
    }

    // A line across a chart with its value on the left.
    static void Mark(Canvas box, double y, string text, double left)
    {
        Fill(box, "Track", left, y, box.ActualWidth - left, 1, 0, 0);
        var t = Small(text);
        t.Width = left - 8;
        t.TextAlignment = TextAlignment.Right;
        Put(box, t, 0, y - 8);
    }

    void ShowWaiting()
    {
        var list = List(Get(view, "waiting"));
        var box = Find<StackPanel>("Waiting");
        box.Children.Clear();
        Find<Border>("WaitingCard").Visibility = list.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        if (list.Count == 0) return;
        int n = list.Count;
        box.Children.Add(new TextBlock { Text = T(n + Form(n, " chat is waiting", "", " chats are waiting"), Form(n, "Сейчас ждёт ", "Сейчас ждут ", "Сейчас ждут ") + n + Form(n, " чат", " чата", " чатов")), FontSize = 16, FontWeight = FontWeights.SemiBold });
        foreach (object item in list)
        {
            var w = Obj(item);
            var t = new TextBlock { Margin = new Thickness(0, 6, 0, 0), TextWrapping = TextWrapping.Wrap };
            t.Inlines.Add(new Run(Title(Get(w, "title"))) { FontWeight = FontWeights.SemiBold });
            t.Inlines.Add(new Run(": " + Get(w, "text")));
            box.Children.Add(t);
        }
    }

    // --- History ---

    void ShowHistory()
    {
        isHistoryOld = false;
        historyAt = DateTime.Now;
        var weeks = List(Get(view, "weeks"));
        bool byWeeks = Find<RadioButton>("TabWeeks").IsChecked == true;
        var box = Find<Grid>("Bars");
        int focused = box.Children.IndexOf(Keyboard.FocusedElement as UIElement);
        box.Children.Clear();
        box.ColumnDefinitions.Clear();
        var arrows = byWeeks || weeks.Count == 0 ? Visibility.Collapsed : Visibility.Visible;
        Find<Button>("Earlier").Visibility = arrows;
        Find<Button>("Later").Visibility = arrows;
        var weekName = Find<TextBlock>("WeekName");
        weekName.MinWidth = arrows == Visibility.Visible ? 150 : 0;
        weekName.Margin = new Thickness(arrows == Visibility.Visible ? 0 : 10, 0, 0, 0);
        weekName.Text = weeks.Count == 0 ? "" : T(Form(weeks.Count, "last week", "", "last " + weeks.Count + " weeks"), "последние " + weeks.Count + Form(weeks.Count, " неделя", " недели", " недель"));
        var split = Find<TextBlock>("WeekSplit");
        split.Inlines.Clear();
        var note = new List<string>();
        if (weeks.Count == 0) note.Add(T("The history appears after a few readings.", "История появится, когда накопится несколько замеров."));
        else if (byWeeks)
        {
            double max = 10;
            foreach (object o in weeks) max = Math.Max(max, NumOr(Get(Obj(o), "total"), 0));
            foreach (object o in weeks)
            {
                var w = Obj(o);
                double from = NumOr(Get(w, "from"), 0), to = NumOr(Get(w, "to"), 0);
                string start = Local(from).ToString(T("MMM d", "d.MM"), Culture), end = Local(to).ToString(T(Local(from).Month == Local(to).Month ? "%d" : "MMM d", "d.MM"), Culture);
                AddBar(box, weeks.Count > 6 ? start : start + "–" + end, Dates(from, to), "week:" + from, w, max, false);
                if (NumOr(Get(w, "total"), 0) > 100.5 && note.Count == 0) note.Add(T("Above 100% means that the limit was reset in the middle of the week.", "Больше 100% бывает, если лимит обнулился посреди недели."));
            }
        }
        else
        {
            shift = Math.Max(0, Math.Min(shift, weeks.Count - 1));
            var w = Obj(weeks[weeks.Count - 1 - shift]);
            double total = NumOr(Get(w, "total"), 0), mine = NumOr(Get(w, "local"), 0), max = 10;
            weekName.Text = Dates(NumOr(Get(w, "from"), 0), NumOr(Get(w, "to"), 0));
            Find<Button>("Earlier").IsEnabled = shift < weeks.Count - 1;
            Find<Button>("Later").IsEnabled = shift > 0;
            split.Inlines.Add(new Run(T(Whole(total) + " total", "всего " + Whole(total)) + "   "));
            AddLegend(split, "Mine", About(mine) + "   ");
            AddLegend(split, "Other", About(Math.Round(total) - Math.Round(mine)));

            var days = List(Get(w, "days"));
            bool isRough = false;
            foreach (object o in days) max = Math.Max(max, NumOr(Get(Obj(o), "local"), 0) + NumOr(Get(Obj(o), "others"), 0));
            foreach (object o in days)
            {
                var d = Obj(o);
                double from = NumOr(Get(d, "from"), 0);
                DateTime a = Local(from), b = Local(NumOr(Get(d, "to"), 0));
                isRough |= Is(d, "isRough");
                // The day of the reset is shared by two weeks, so say which part of it this is.
                string part = a.TimeOfDay != TimeSpan.Zero ? T(", after ", " после ") + Time(a) : b.TimeOfDay != TimeSpan.Zero ? T(", before ", " до ") + Time(b) : "";
                string name = isRussian ? a.ToString("d MMMM (ddd)", Culture).ToLower(Culture) : a.ToString("ddd, MMM d", Culture);
                string label = isRussian ? a.ToString("ddd d", Culture).ToLower(Culture) : a.ToString("ddd d", Culture);
                AddBar(box, label, name + part, "day:" + from, d, max, Is(d, "isFuture"));
            }
            var resets = List(Get(w, "resets"));
            if (resets.Count > 0)
            {
                string day = Local(NumOr(resets[0], 0)).ToString(T("MMM d", "d.MM"), Culture);
                note.Add(T("The limit was reset early on " + day + ", so the week can add up to more than 100%.", "Лимит " + day + " обнулился раньше срока, поэтому сумма за неделю может быть больше 100%."));
            }
            double? lastAt = Num(Get(w, "lastAt"));
            if (lastAt.HasValue) note.Add(T("There were no readings after " + Moment(lastAt.Value) + ", other devices may have spent more.", "После " + When(lastAt.Value) + " замеров не было, другие устройства могли потратить больше."));
            if (isRough) note.Add(T("Pale: hardly any readings, so what other devices spent is spread evenly over those days.", "Бледным: замеров почти не было, расход других устройств разложен по дням поровну."));
        }
        if (weeks.Count > 0 && note.Count < 2) note.Add(T("Click a bar in any chart to see the details on the right.", "Нажми на столбик на любом графике, чтобы увидеть подробности справа."));
        Find<TextBlock>("HistoryNote").Text = string.Join(" ", note.ToArray());
        if (focused >= 0 && focused < box.Children.Count) box.Children[focused].Focus();
    }

    void AddBar(Grid box, string label, string name, string key, Dictionary<string, object> d, double max, bool isFuture)
    {
        const double Tall = 100;
        double mine = NumOr(Get(d, "local"), 0);
        double others = d.ContainsKey("others") ? NumOr(Get(d, "others"), 0) : NumOr(Get(d, "total"), 0) - mine;
        var column = new StackPanel { VerticalAlignment = VerticalAlignment.Bottom };
        if (!isFuture)
        {
            column.Children.Add(new TextBlock { Text = Whole(mine + others), TextAlignment = TextAlignment.Center, FontSize = 13, Margin = new Thickness(0, 0, 0, 4) });
            var theirs = Part("Other", others / max * Tall, new CornerRadius(3, 3, 0, 0));
            if (Is(d, "isRough")) theirs.Opacity = 0.5;
            column.Children.Add(theirs);
            column.Children.Add(Part("Mine", mine / max * Tall, new CornerRadius(0)));
        }
        column.Children.Add(Part("Line", 2, new CornerRadius(0)));
        var text = Note(label);
        text.TextWrapping = TextWrapping.NoWrap;
        text.TextAlignment = TextAlignment.Center;
        text.FontSize = 13;
        text.Margin = new Thickness(0, 5, 0, 0);
        if (key == picked) text.SetResourceReference(TextBlock.ForegroundProperty, "Ink");
        column.Children.Add(text);

        var button = new Button { Content = column, Style = (Style)window.Resources["Flat"], Padding = new Thickness(0, 6, 0, 6), IsHitTestVisible = !isFuture, Focusable = !isFuture };
        string about = name + ": " + T("this PC ", "этот компьютер ") + About(mine) + ", " + T("other devices ", "другие устройства ") + About(others);
        if (!isFuture) button.ToolTip = about;
        AutomationProperties.SetName(button, isFuture ? name : about);
        if (key == picked) button.SetResourceReference(Control.BackgroundProperty, "Track");
        button.Click += delegate { Pick(key, name); };
        Grid.SetColumn(button, box.ColumnDefinitions.Count);
        box.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        box.Children.Add(button);
    }

    static Border Part(string brush, double height, CornerRadius corner)
    {
        var b = new Border { Height = Math.Max(0, height), Margin = new Thickness(8, 0, 8, 0), CornerRadius = corner };
        b.SetResourceReference(Border.BackgroundProperty, brush);
        return b;
    }

    // A column was chosen: the card with this PC's spending shows that hour, day or week.
    void Pick(string key, string name, Dictionary<string, object> stats = null)
    {
        picked = key;
        pickedName = name;
        pickedStats = stats;
        foreach (var t in tabs.Values) t.IsChecked = false;
        var weeks = List(Get(view, "weeks"));
        for (int i = 0; i < weeks.Count; i++) if (key == "week:" + NumOr(Get(Obj(weeks[i]), "from"), 0)) shift = weeks.Count - 1 - i;
        ShowHistory();
        ShowPace();
        ShowPeriod();
    }

    Dictionary<string, object> PickedStats()
    {
        if (pickedStats != null) return pickedStats;
        foreach (object o in List(Get(view, "weeks")))
        {
            var w = Obj(o);
            if (picked == "week:" + NumOr(Get(w, "from"), 0)) return Obj(Get(w, "stats"));
            foreach (object x in List(Get(w, "days"))) if (picked == "day:" + NumOr(Get(Obj(x), "from"), 0)) return Obj(Get(Obj(x), "stats"));
        }
        return new Dictionary<string, object>();
    }

    // --- What this PC spent ---

    void ShowPeriod()
    {
        Find<TextBlock>("LocalTitle").Text = T("This PC", "С этого компьютера") + (picked != null ? ", " + pickedName : "");
        if (view == null) return;
        string key = "five_hour";
        foreach (var t in tabs) if (t.Value.IsChecked == true) key = t.Key;
        var p = picked != null ? PickedStats() : Obj(Get(Obj(Get(view, "periods")), key));
        bool ready = Is(view, "isFresh") || NumOr(Get(p, "requests"), 0) > 0;
        double output = NumOr(Get(p, "out"), 0);
        double all = output + NumOr(Get(p, "in"), 0) + NumOr(Get(p, "read"), 0) + NumOr(Get(p, "write"), 0);
        Find<TextBlock>("Messages").Text = ready ? Count(NumOr(Get(p, "messages"), 0)) : "…";
        Find<TextBlock>("Requests").Text = ready ? Count(NumOr(Get(p, "requests"), 0)) : "…";
        Find<TextBlock>("Tokens").Text = ready ? Count(all) : "…";
        Find<StackPanel>("TokensBox").ToolTip = T("Tokens: everything Claude read and wrote. Replies: ", "Токены: всё, что Claude прочитал и написал. В ответах: ") + Count(output) + ".";
        Find<TextBlock>("Cost").Text = ready ? Money(NumOr(Get(p, "cost"), 0)) : "…";
        var box = Find<StackPanel>("Chats");
        box.Children.Clear();
        var chats = List(Get(p, "chats"));
        if (!ready) { box.Children.Add(Note(T("Counting. The first time takes up to a minute.", "Считаю расход. В первый раз это занимает до минуты."))); return; }
        if (chats.Count == 0) { box.Children.Add(Note(T("No requests from this PC in this period.", "За это время запросов с этого компьютера не было."))); return; }
        double max = 0;
        foreach (object c in chats) max = Math.Max(max, NumOr(Get(Obj(c), "cost"), 0));
        foreach (object c in chats) if (box.Children.Count < 5) box.Children.Add(ChatRow(Obj(c), max));
    }

    static TextBlock Note(string text)
    {
        var t = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap };
        t.SetResourceReference(TextBlock.ForegroundProperty, "Muted");
        return t;
    }

    static FrameworkElement ChatRow(Dictionary<string, object> c, double max)
    {
        double value = NumOr(Get(c, "cost"), 0);
        int n = (int)NumOr(Get(c, "requests"), 0);
        var row = new Grid { Margin = new Thickness(0, 2, 0, 3) };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(112) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(68) });
        var title = new TextBlock { Text = Title(Get(c, "title")), TextTrimming = TextTrimming.CharacterEllipsis };
        title.ToolTip = title.Text;
        var requests = Note(n + T(Form(n, " request", "", " requests"), Form(n, " запрос", " запроса", " запросов")));
        requests.TextAlignment = TextAlignment.Right;
        var price = new TextBlock { Text = Money(value), TextAlignment = TextAlignment.Right };
        var bar = new Grid { Height = 3, Margin = new Thickness(0, 24, 0, 0), VerticalAlignment = VerticalAlignment.Top };
        double part = max > 0 ? value / max : 0;
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(part, GridUnitType.Star) });
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1 - part, GridUnitType.Star) });
        var fill = new Border { CornerRadius = new CornerRadius(1.5) };
        fill.SetResourceReference(Border.BackgroundProperty, "Mine");
        bar.Children.Add(fill);
        Grid.SetColumn(requests, 1);
        Grid.SetColumn(price, 2);
        Grid.SetColumnSpan(bar, 3);
        row.Children.Add(title); row.Children.Add(requests); row.Children.Add(price); row.Children.Add(bar);
        return row;
    }

    // --- Settings and reading the data ---

    void Save()
    {
        if (!hasConfig) return;
        var config = new Dictionary<string, object>();
        config["on"] = Find<CheckBox>("On").IsChecked == true;
        config["lang"] = T("en", "ru"); // the mod uses it for the texts in chats
        foreach (var r in rows) config[r.Key] = new Dictionary<string, object> { { "on", r.On.IsChecked == true }, { "limit", (int)r.Limit.Value } };
        try
        {
            string temp = ConfigPath + "." + Process.GetCurrentProcess().Id + ".tmp";
            File.WriteAllText(temp, new JavaScriptSerializer().Serialize(config), new UTF8Encoding(false));
            if (File.Exists(ConfigPath)) File.Replace(temp, ConfigPath, null); else File.Move(temp, ConfigPath);
        }
        catch (Exception e) { Find<TextBlock>("Foot").Text = T("Could not save the settings: ", "Не удалось сохранить настройки: ") + e.Message; }
    }

    static string Node()
    {
        try
        {
            string saved = File.ReadAllText(Path.Combine(Home, "node.txt"), Encoding.UTF8).Trim();
            if (File.Exists(saved)) return saved;
        }
        catch { }
        return "node.exe";
    }

    void Refresh(bool isFirst)
    {
        if (isBusy) return;
        isBusy = true;
        ThreadPool.QueueUserWorkItem(delegate
        {
            string problem = null;
            try
            {
                var start = new ProcessStartInfo(Node(), "\"" + Path.Combine(Home, "collect.mjs") + "\"" + (isFirst ? "" : " --fresh"))
                {
                    UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8, WorkingDirectory = Home
                };
                using (var p = Process.Start(start))
                {
                    var errors = new StringBuilder();
                    p.ErrorDataReceived += (s, e) => { if (e.Data != null) errors.AppendLine(e.Data); };
                    p.BeginErrorReadLine();
                    string line;
                    while ((line = p.StandardOutput.ReadLine()) != null)
                    {
                        var data = Parse(line);
                        window.Dispatcher.BeginInvoke((Action)delegate { Apply(data); });
                    }
                    p.WaitForExit();
                    if (p.ExitCode != 0) problem = errors.Length > 0 ? errors.ToString().Trim() : "exit code " + p.ExitCode;
                }
            }
            catch (Exception e) { problem = e.Message; }
            RetireGuard();
            window.Dispatcher.BeginInvoke((Action)delegate
            {
                isBusy = false;
                if (problem != null) Find<TextBlock>("Foot").Text = T("Could not read the data: ", "Не удалось прочитать данные: ") + problem.Substring(0, Math.Min(300, problem.Length));
            });
        });
    }

    // The guard hook in settings.json is only needed for chats that were open before the installation.
    // Once they are all gone, it is removed.
    static void RetireGuard()
    {
        try
        {
            string flag = Path.Combine(Home, "guard.on"), claude = Path.GetDirectoryName(Home.TrimEnd('\\'));
            if (!File.Exists(flag)) return;
            var born = Directory.GetCreationTime(Path.Combine(claude, @"skills\limit-pause"));
            foreach (var p in Process.GetProcessesByName("claude"))
                using (p) try { if (Regex.IsMatch(p.MainModule.FileName, @"claude-code|\\\.local\\|\\npm\\") && p.StartTime < born) return; } catch { }
            string args = "\"" + Path.Combine(Home, "settings.mjs") + "\" remove \"" + Path.Combine(claude, "settings.json") + "\" \"" + Path.Combine(Home, "guard.mjs") + "\"";
            using (var p = Process.Start(new ProcessStartInfo(Node(), args) { UseShellExecute = false, CreateNoWindow = true }))
                if (p.WaitForExit(15000) && p.ExitCode == 0) File.Delete(flag);
        }
        catch { } // try again at the next refresh
    }

    static Dictionary<string, object> Parse(string json)
    {
        return (Dictionary<string, object>)Walk(new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.DeserializeObject(json));
    }

    // DeserializeObject returns arrays as object[], this turns them all into ArrayList.
    static object Walk(object o)
    {
        var d = o as Dictionary<string, object>;
        if (d != null)
        {
            foreach (string k in new List<string>(d.Keys)) d[k] = Walk(d[k]);
            return d;
        }
        var a = o as object[];
        if (a == null) return o;
        var list = new ArrayList();
        foreach (object x in a) list.Add(Walk(x));
        return list;
    }

    void Shot(string file)
    {
        window.UpdateLayout();
        var page = Find<StackPanel>("Page");
        double w = page.ActualWidth + 48, h = page.ActualHeight + 36, scale = 1.5;
        var image = new RenderTargetBitmap((int)(w * scale), (int)(h * scale), 96 * scale, 96 * scale, PixelFormats.Pbgra32);
        var v = new DrawingVisual();
        using (var dc = v.RenderOpen())
        {
            dc.DrawRectangle((Brush)window.Resources["Bg"], null, new Rect(0, 0, w, h));
            dc.DrawRectangle(new VisualBrush(page) { Stretch = Stretch.None }, null, new Rect(24, 20, page.ActualWidth, page.ActualHeight));
        }
        image.Render(v);
        var png = new PngBitmapEncoder();
        png.Frames.Add(BitmapFrame.Create(image));
        using (var s = File.Create(file)) png.Save(s);
    }

    static void TakeShot(Application app, Dictionary<string, string> options, string theme)
    {
        var panel = new Panel(theme);
        var data = Parse(File.ReadAllText(options["--view"], Encoding.UTF8));
        panel.window.ShowInTaskbar = false;
        panel.window.WindowStartupLocation = WindowStartupLocation.Manual;
        panel.window.Left = -4000;
        panel.window.Loaded += delegate
        {
            if (options.ContainsKey("--tab")) panel.tabs[options["--tab"]].IsChecked = true;
            if (options.ContainsKey("--back")) panel.shift = int.Parse(options["--back"]);
            panel.Apply(data);
            if (options.ContainsKey("--history")) panel.Find<RadioButton>("TabWeeks").IsChecked = true;
            if (options.ContainsKey("--speed")) panel.rows.Find(r => r.Key == options["--speed"]).Pick.IsChecked = true;
            if (options.ContainsKey("--hour")) ((Button)panel.Find<Canvas>("Pace").Children[int.Parse(options["--hour"])]).RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
            if (options.ContainsKey("--bar")) ((Button)panel.Find<Grid>("Bars").Children[int.Parse(options["--bar"])]).RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
            panel.window.Dispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, (Action)delegate { panel.Shot(options["--shot"]); app.Shutdown(); });
        };
        app.Run(panel.window);
    }

    [STAThread]
    static void Main(string[] args)
    {
        var options = new Dictionary<string, string>();
        string theme = null;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i].StartsWith("--") && i + 1 < args.Length) options[args[i]] = args[++i];
            else if (args[i] == "light" || args[i] == "dark") theme = args[i];
            else if (args[i] == "en" || args[i] == "ru") isRussian = args[i] == "ru";
        }
        var app = new Application();
        if (options.ContainsKey("--view")) { TakeShot(app, options, theme); return; }

        bool isOnly;
        using (var once = new Mutex(true, "LimitPausePanel", out isOnly))
        using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, "LimitPausePanelShow"))
        {
            if (!isOnly) { show.Set(); return; } // bring the window that is already open to the front
            var panel = new Panel(theme);
            new Thread(delegate()
            {
                while (show.WaitOne()) panel.window.Dispatcher.BeginInvoke((Action)delegate
                {
                    if (panel.window.WindowState == WindowState.Minimized) panel.window.WindowState = WindowState.Normal;
                    panel.window.Activate();
                });
            }) { IsBackground = true }.Start();
            panel.window.Loaded += delegate { panel.Refresh(true); };
            var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(15) };
            timer.Tick += delegate { if (panel.window.WindowState != WindowState.Minimized) panel.Refresh(false); };
            timer.Start();
            app.Run(panel.window);
        }
    }
}
