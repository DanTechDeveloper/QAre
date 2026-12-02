"""Entry point for the QAre optical file transfer sender.

Usage:
    python main.py              # Launch the GUI
    python main.py --selfcheck  # Run regression tests
"""

import sys
import tkinter as tk


def main():
    if "--selfcheck" in sys.argv:
        from selfcheck import run
        run()
    else:
        from app import QROpticalSender
        root = tk.Tk()
        QROpticalSender(root)
        root.mainloop()


if __name__ == "__main__":
    main()
