import re

path = r'C:\Users\josel\Documents\Joseline_Esther\timber\components\admin\GalleryUploadPanel.tsx'
with open(path, 'r') as f:
    content = f.read()

old = """    const unsubAuth = onAuthStateChanged(auth, async (user) => {
          setAuthState({ user, idToken: token, isLoadingToken: false });
        } catch (error) {
          console.warn('[gallery] Failed to get ID token:', error);
          setAuthState({ user, idToken: null, isLoadingToken: false });
        }
      } else {
        setAuthState({ user: null, idToken: null, isLoadingToken: false });
      }"""

new = """    const unsubAuth = onAuthStateChanged(auth, async (user) => {
      try {
        const token = user ? await user.getIdToken() : null;
        setAuthState({ user, idToken: token, isLoadingToken: false });
      } catch (error) {
        console.warn('[gallery] Failed to get ID token:', error);
        setAuthState({ user, idToken: null, isLoadingToken: false });
      }
      if (!user) {
        setAuthState({ user: null, idToken: null, isLoadingToken: false });
      }"""

if old in content:
    content = content.replace(old, new)
    with open(path, 'w') as f:
        f.write(content)
    print('Replaced successfully')
else:
    print('Old string not found')
    # Debug: print the exact section
    idx = content.find('onAuthStateChanged')
    if idx >= 0:
        print('Found onAuthStateChanged at', idx)
        print('Context 500 chars:')
        print(repr(content[idx:idx+500]))