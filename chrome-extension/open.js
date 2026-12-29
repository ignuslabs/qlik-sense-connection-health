'use strict';

async function openChecker() {
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  const url = new URL(tab.url);
  if (url.protocol !== 'https:' || !/\/(?:hub|qmc|sense|dataloadeditor)(?:\/|$)/i.test(url.pathname)) {
    throw new Error('Sign in to Qlik and open the HTTPS Hub, QMC or a Sense app. Then click the extension again.');
  }
  const target = {tabId: tab.id};
  await chrome.scripting.insertCSS({target, files: ['panel.css']});
  await chrome.scripting.executeScript({target, world: 'MAIN', files: ['checker.js']});
  window.close();
}

openChecker().catch(error => {
  document.querySelector('[role=status]').textContent = error.message.startsWith('Sign in to Qlik')
    ? error.message
    : 'Open your Qlik site in this tab and allow the extension to run when clicked.';
});
