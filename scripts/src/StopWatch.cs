using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace Slop
{
    // Hears Escape while no session runs, such as between two calls of an agent that
    // released control. It only listens. The key still reaches the app that has focus.
    // It ends when its host closes the input stream or exits.
    internal static class StopWatch
    {
        delegate IntPtr KeyboardProc(int code, IntPtr message, IntPtr data);
        [StructLayout(LayoutKind.Sequential)]
        struct Message
        {
            public IntPtr window;
            public uint message;
            public UIntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public Point point;
            public uint reserved;
        }
        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int kind, KeyboardProc callback, IntPtr module, uint thread);
        [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
        [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
        [DllImport("user32.dll")] static extern int GetMessage(out Message msg, IntPtr hwnd, uint min, uint max);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);

        static readonly AutoResetEvent Pressed = new AutoResetEvent(false);

        // A key that Slop itself sent carries its marker and is no request to stop.
        internal static bool IsUserEscape(int code, long message, int key, int flags, long extra)
        {
            if (code != 0 || key != 27 || (message != 0x100 && message != 0x104)) return false;
            return (flags & 0x10) == 0 || extra != (long)Input.Marker.ToUInt64();
        }

        static IntPtr OnKeyboard(int code, IntPtr message, IntPtr data)
        {
            // Never write from here. Windows drops a hook that answers late.
            if (code == 0 && IsUserEscape(code, message.ToInt64(), Marshal.ReadInt32(data),
                Marshal.ReadInt32(data, 8), Marshal.ReadIntPtr(data, 16).ToInt64())) Pressed.Set();
            return CallNextHookEx(IntPtr.Zero, code, message, data);
        }

        internal static int Run()
        {
            KeyboardProc callback = OnKeyboard;
            IntPtr hook = SetWindowsHookEx(13, callback, GetModuleHandle(null), 0);
            if (hook == IntPtr.Zero) return 2;
            var output = new StreamWriter(Console.OpenStandardOutput()) { AutoFlush = true };
            // The host can be gone already.
            try { output.WriteLine("{\"watching\":true}"); }
            catch (IOException) { UnhookWindowsHookEx(hook); return 0; }
            var writer = new Thread(delegate()
            {
                try { while (true) { Pressed.WaitOne(); output.WriteLine("{\"stopped\":\"escape\"}"); } }
                catch (IOException) { Environment.Exit(0); }
            }) { IsBackground = true };
            writer.Start();
            var reader = new Thread(delegate()
            {
                try { using (Stream input = Console.OpenStandardInput()) while (input.ReadByte() >= 0) { } }
                catch (IOException) { }
                Environment.Exit(0);
            }) { IsBackground = true };
            reader.Start();
            Message msg;
            while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { }
            UnhookWindowsHookEx(hook);
            GC.KeepAlive(callback);
            return 0;
        }
    }
}
