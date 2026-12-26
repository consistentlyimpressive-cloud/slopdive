using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Windows.Automation;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace Slop
{
    internal static partial class Desktop
    {
        internal static WindowIdentity RequireTaskOwner(Map a)
        {
            var target=new WindowIdentity(a);
            IntPtr host=target.Handle;
            if(target.Pid!=Opt.Num(a,"taskPid",1,int.MaxValue) || Foreground()!=host ||
               !IsWindowEnabled(host) || IsIconic(host) || ActivePopup(host)!=IntPtr.Zero)
                throw new Exception("Task owner or window state changed. Inspect before continuing.");
            if(a.ContainsKey("taskTitle")) RequireTitle(host,Opt.Str(a,"taskTitle"));
            return target;
        }

        // A cheap window snapshot without walking the UI tree or encoding an image.
        public static object State(Map a,WindowIdentity? verified=null)
        {
            var target=verified ?? new WindowIdentity(a);
            var host=target.Handle;
            if(a.ContainsKey("title")) RequireTitle(host,Opt.Str(a,"title"));
            var popup=ActivePopup(host);
            bool enabled=IsWindowEnabled(host), active=Foreground()==host, minimized=IsIconic(host);
            if(a.ContainsKey("taskState"))
            {
                string title=ReadTitle(host);
                if(title==null) throw new Exception("Cannot identify the task window title. Inspect before continuing.");
                if(a.ContainsKey("lookup"))
                {
                    int owner=target.Pid;
                    using(var proc=Process.GetProcessById(owner))
                        return new {window=host.ToInt64(),pid=owner,active=active,enabled=enabled,
                            minimized=minimized,title=title,app=proc.ProcessName,
                            popup=popup==IntPtr.Zero ? null : DialogInfo(popup)};
                }
                return new {window=host.ToInt64(),pid=target.Pid,active=active,enabled=enabled,
                    minimized=minimized,title=title,popup=popup==IntPtr.Zero ? null : DialogInfo(popup)};
            }
            var blocker=enabled || popup!=IntPtr.Zero ? IntPtr.Zero : Blocker(host);
            if(blocker!=IntPtr.Zero)
                return new {window=host.ToInt64(),pid=target.Pid,active=active,enabled=enabled,
                    minimized=minimized,bounds=minimized ? null : Box(Bounds(host)),blocker=DialogInfo(blocker)};
            return new {window=host.ToInt64(),pid=target.Pid,active=active,enabled=enabled,
                minimized=minimized,bounds=minimized ? null : Box(Bounds(host)),
                popup=popup==IntPtr.Zero ? null : DialogInfo(popup)};
        }

        // Another process can put its dialog over an app, such as a sign-in. That is no popup of the app, so
        // no step ever moves there on its own. It is only named.
        static IntPtr Blocker(IntPtr host)
        {
            var found=IntPtr.Zero;
            EnumWindows(delegate(IntPtr h,IntPtr data) {
                if(GetWindow(h,4)!=host || !Visible(h) || !IsWindowEnabled(h)) return true;
                found=h;
                return false;
            },IntPtr.Zero);
            return found;
        }

        // A tab switch, close or file open can leave input in the same window
        // while changing the document. Destructive keys name the exact title,
        // and it is read again right before each press.
        static string ReadTitle(IntPtr host)
        {
            var text=new System.Text.StringBuilder(1024);
            int n=GetWindowText(host,text,text.Capacity);
            return n>0 && n<text.Capacity-1 ? text.ToString() : null;
        }
        internal static void RequireTitle(IntPtr host,string expected)
        {
            string title=ReadTitle(host);
            if(title==null || !string.Equals(title,expected,StringComparison.OrdinalIgnoreCase))
                throw new Exception("The window title is "+(title==null ? "unreadable" : "\""+title+"\"")+
                    ", not \""+expected+"\". Stopped before the next input. Inspect the window.");
        }

        [System.Runtime.InteropServices.DllImport("user32.dll",EntryPoint="GetWindowLongW")] static extern uint EditStyle(IntPtr h,int index);

        static readonly CacheRequest ValueCache = CreateValueCache();
        static CacheRequest CreateValueCache()
        {
            var cache = new CacheRequest {TreeScope = TreeScope.Element, AutomationElementMode = AutomationElementMode.Full};
            cache.Add(AutomationElement.IsPasswordProperty);
            cache.Add(AutomationElement.IsEnabledProperty);
            cache.Add(AutomationElement.IsOffscreenProperty);
            cache.Add(ValuePattern.Pattern);
            cache.Add(ValuePattern.ValueProperty);
            cache.Add(ValuePattern.IsReadOnlyProperty);
            cache.Add(AutomationElement.NativeWindowHandleProperty);
            return cache;
        }

        // Typed UIA accessors can supply false for an unsupported property.
        static bool TaskValueAllowed(AutomationElement el)
        {
            return (el.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty,true) as bool?) == false;
        }

        static AutomationElement TaskValueSnapshot(AutomationElement el)
        {
            if (!TaskValueAllowed(el)) return null;
            var cached = el.GetUpdatedCache(ValueCache);
            object pattern;
            if ((cached.GetCachedPropertyValue(AutomationElement.IsPasswordProperty,true) as bool?) != false ||
                !cached.TryGetCachedPattern(ValuePattern.Pattern,out pattern)) return null;
            return cached;
        }

        // Private task-mode scans only (never the public ui op): the current text of
        // a non-password Edit or ComboBox for the local model, bounded to 200
        // characters, plus whether it is read-only or a multi-line Win32 edit.
        static void ReadValue(AutomationElement el, ControlType type, Map row)
        {
            if (type != ControlType.Edit && type != ControlType.ComboBox) return;
            var cached = TaskValueSnapshot(el);
            if (cached == null) return;
            string text = cached.GetCachedPropertyValue(ValuePattern.ValueProperty,true) as string;
            // UIA defaults to read-only when the provider does not report this property.
            bool readOnly = cached.GetCachedPropertyValue(ValuePattern.IsReadOnlyProperty,true) as bool? ?? true;
            bool multiline = text != null && text.IndexOf('\n') >= 0;
            if (!multiline && type == ControlType.Edit)
            {
                int hwnd = cached.GetCachedPropertyValue(AutomationElement.NativeWindowHandleProperty,true) as int? ?? 0;
                multiline = hwnd != 0 && (EditStyle(new IntPtr(hwnd),-16) & 0x4) != 0;
            }
            if (!TaskValueAllowed(el)) return;
            if (readOnly) row["readOnly"] = true;
            if (multiline) row["multiline"] = true;
            if (text == null) return;
            const int limit = 200;
            if (text.Length > limit)
            {
                text = text.Substring(0,Char.IsHighSurrogate(text[limit-1]) ? limit-1 : limit);
                row["valueCut"] = true;
            }
            row["value"] = text;
        }

        static void RequireEmptyEdit(AutomationElement focus,ControlType type)
        {
            var cached = type == ControlType.Edit ? TaskValueSnapshot(focus) : null;
            if (cached == null || (cached.GetCachedPropertyValue(ValuePattern.IsReadOnlyProperty,true) as bool?) != false ||
                (cached.GetCachedPropertyValue(ValuePattern.ValueProperty,true) as string) != "" || !TaskValueAllowed(focus))
                throw new Exception("Field no longer empty or editable. No text sent.");
        }

        // Don't infer selection from focus or a highlight. Expose only states that
        // the application actually reports for a selectable control.
        static void ReadSelection(Observed item, Map result,bool cached)
        {
            var type=item.Type;
            if(type==ControlType.ListItem || type==ControlType.TabItem || type==ControlType.TreeItem ||
               type==ControlType.RadioButton || type==ControlType.DataItem)
            {
                object selected=cached ? item.Element.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty,true)
                                       : item.Element.GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty,true);
                if(selected is bool) result["selected"]=selected;
            }
            if(type==ControlType.CheckBox || type==ControlType.MenuItem || type==ControlType.Button)
            {
                object toggle=cached ? item.Element.GetCachedPropertyValue(TogglePattern.ToggleStateProperty,true)
                                     : item.Element.GetCurrentPropertyValue(TogglePattern.ToggleStateProperty,true);
                if(toggle is ToggleState) result["toggle"]=toggle.ToString();
            }
        }

        // Poll locally while an app is loading. Exactly one enabled result, a
        // complete scan and unchanged foreground ownership are all required.
        public static object Until(Map a)
        {
            IntPtr host=Window(a);
            int pid=ProcessOf(host), timeout=Opt.Num(a,"ms",50,5000,2000);
            var clock=Stopwatch.StartNew();
            while(clock.ElapsedMilliseconds<timeout)
            {
                Session.CheckDesktop();
                if(ProcessOf(host)!=pid || Foreground()!=host)
                    throw new Exception("Focus changed while waiting for a control. Inspect state.");
                if(IsWindowEnabled(host))
                {
                    Map scan=(Map)UI(a);
                    if((bool)scan["partial"])
                    {
                        if (!scan.ContainsKey("changed")) throw new Exception("Incomplete UI scan. Inspect the window.");
                        Session.Pause(15);
                        continue;
                    }
                    var hits=(List<object>)scan["controls"];
                    bool any=a.ContainsKey("any") && (bool)a["any"];
                    if(hits.Count>1 && !any) throw new Exception("Ambiguous control name. Inspect ui.");
                    if(hits.Count>0 && (any ? hits.Exists(h => (bool)((Map)h)["enabled"]) : (bool)((Map)hits[0])["enabled"]) &&
                       Foreground()==host && ProcessOf(host)==pid && IsWindowEnabled(host) && clock.ElapsedMilliseconds<timeout)
                    {
                        scan["waitedMs"]=clock.ElapsedMilliseconds;
                        return scan;
                    }
                }
                int left=timeout-(int)clock.ElapsedMilliseconds;
                if(left>0) Session.Pause(Math.Min(45,left));
            }
            throw new Exception("Timed out waiting for a unique enabled control. Inspect before any more input.");
        }
    }
}
