package io.github.bermudi.goblin;

import android.content.Intent;
import android.os.Bundle;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;
import androidx.appcompat.app.AppCompatActivity;
import androidx.lifecycle.MutableLiveData;
import androidx.lifecycle.ViewModel;
import androidx.lifecycle.ViewModelProvider;

public class SetupActivity extends AppCompatActivity {

    public static class Check extends ViewModel {

        final MutableLiveData<String[]> result = new MutableLiveData<>();
        boolean running;
        String shownError;

        void start(String url) {
            if (running) {
                return;
            }
            running = true;
            new Thread(() -> result.postValue(new String[] { url, ServerAddress.check(url) }), "server-address-check").start();
        }
    }

    private EditText addressField;
    private Button connectButton;
    private TextView errorLine;
    private Check check;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_setup);
        setTitle(R.string.setup_title);

        addressField = findViewById(R.id.server_address);
        connectButton = findViewById(R.id.connect);
        errorLine = findViewById(R.id.error);
        check = new ViewModelProvider(this).get(Check.class);

        String saved = ServerAddress.saved(this);
        if (saved != null && savedInstanceState == null) {
            addressField.setText(saved);
        }
        connectButton.setEnabled(!check.running);
        if (check.shownError != null) {
            showError(check.shownError);
        }
        addressField.setOnEditorActionListener((view, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_GO) {
                connect();
                return true;
            }
            return false;
        });
        connectButton.setOnClickListener(view -> connect());
        check.result.observe(this, result -> {
            if (result == null) {
                return;
            }
            check.result.setValue(null);
            check.running = false;
            onChecked(result[0], result[1]);
        });
    }

    private void connect() {
        if (check.running) {
            return;
        }
        String url = ServerAddress.normalize(addressField.getText().toString());
        if (url == null) {
            showError(getString(R.string.setup_error_not_an_address));
            return;
        }
        connectButton.setEnabled(false);
        check.shownError = null;
        errorLine.setVisibility(View.GONE);
        addressField.setText(url);
        check.start(url);
    }

    private void onChecked(String url, String error) {
        if (error != null) {
            connectButton.setEnabled(true);
            showError(error);
            return;
        }
        ServerAddress.save(this, url);
        startActivity(
            new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK)
        );
        finish();
    }

    private void showError(String message) {
        check.shownError = message;
        errorLine.setText(message);
        errorLine.setVisibility(View.VISIBLE);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && addressField.getText().length() == 0) {
            addressField.requestFocus();
            ((InputMethodManager) getSystemService(INPUT_METHOD_SERVICE)).showSoftInput(addressField, InputMethodManager.SHOW_IMPLICIT);
        }
    }
}
